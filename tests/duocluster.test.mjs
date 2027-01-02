import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const TWEAK_SRC = fs.readFileSync(path.join(ROOT, "tweaks", "DuoCluster", "tweak.js"), "utf8");
const PKG_JSON = JSON.parse(fs.readFileSync(path.join(ROOT, "tweaks", "DuoCluster", "package.json"), "utf8"));

/**
 * Faithful simulator of jinsb 2.x's Script.m Objective-C bridge:
 * - Every remote ObjC object returned to JS is wrapped in a BRAND NEW Proxy
 *   (catches any accidental Proxy `===` or Map-key identity bugs).
 * - CGPath and CGColor are opaque JSPtr objects that throw if coerced to number.
 * - STUIStatusBarDualCellularSignalView explicitly lacks `activeColor`
 *   (fails test if called without respondsToSelector: — Issue #65).
 * - UIColor.getRed:green:blue:alpha: throws (out-pointers unsupported in JS).
 */
function createJinsbHarness(opts = {}) {
  const logs = [];
  const goneCalls = [];
  const hooks = new Map(); // "Class|sel" -> fn
  const prefHandlers = [];
  const switchHandlers = [];
  const timers = []; // { kind: 'after'|'every', delay, fn, cancelled }
  const errors = [];
  const stats = {
    setPathCalls: 0,
    dualActiveColorCalls: 0,
    invalidSelectorCalls: [],
  };

  let nextPtr = 0xff00000100000000n; // > 2^53 to simulate A19 Pro MTE tagged pointers

  function makeOpaquePtr(kind, meta) {
    const addr = nextPtr;
    nextPtr += 16n;
    const hex = "0x" + addr.toString(16);
    const ptr = {
      __ptrKind: kind,
      __ptrMeta: meta,
      __addr: hex,
      toString() {
        return hex;
      },
      valueOf() {
        throw new Error(`Opaque ${kind} JSPtr (${hex}) must NOT be coerced to a JS number!`);
      },
    };
    return ptr;
  }

  function isWrappedProxy(v) {
    return v && typeof v === "object" && "__rawObj" in v;
  }

  function unwrap(v) {
    if (Array.isArray(v)) return v.map(unwrap);
    if (isWrappedProxy(v)) return v.__rawObj;
    return v;
  }

  let nextOid = 1;
  function makeObj(className, methods = {}, props = {}) {
    const obj = {
      __oid: nextOid++,
      __class: className,
      __methods: methods,
      __props: props,
    };
    return obj;
  }

  function defaultMethods(obj) {
    const eq = (other) => {
      const same = !!(other && other.__oid === obj.__oid);
      return opts.numericBool ? (same ? 1 : 0) : same;
    };
    return {
      class: () => makeClassObj(obj.__class),
      isEqual_: eq,
      "isEqual:": eq,
      respondsToSelector_: (sel) => hasMethod(obj, sel),
      "respondsToSelector:": (sel) => hasMethod(obj, sel),
      description: () => `<${obj.__class}: ${obj.__oid}>`,
    };
  }

  function hasMethod(obj, sel) {
    if (Object.prototype.hasOwnProperty.call(obj.__methods, sel)) return true;
    const colonless = sel.endsWith(":") ? sel.slice(0, -1) + "_" : null;
    if (colonless && Object.prototype.hasOwnProperty.call(obj.__methods, colonless)) return true;
    const defs = defaultMethods(obj);
    return Object.prototype.hasOwnProperty.call(defs, sel);
  }

  function selectorFor(obj, name, nargs) {
    if (name.includes(":") || !name.includes("_") || nargs === 0 || !name.endsWith("_")) return name;
    const chars = name.split("");
    chars[chars.length - 1] = ":";
    const lead = name.match(/^_*/)[0].length;
    const inner = [];
    for (let i = lead; i < name.length - 1; i++) {
      if (name[i] === "_") inner.push(i);
    }
    const need = nargs - 1;
    function pick(from, left) {
      if (left === 0) {
        const cand = chars.join("");
        return hasMethod(obj, cand) ? cand : null;
      }
      for (let i = from; i + left <= inner.length; i++) {
        chars[inner[i]] = ":";
        const hit = pick(i + 1, left - 1);
        if (hit) return hit;
        chars[inner[i]] = "_";
      }
      return null;
    }
    return inner.length >= need ? pick(0, need) || chars.join("") : chars.join("");
  }

  function callRaw(obj, rawSel, rawArgs) {
    if (!obj) return null;
    const sel = selectorFor(obj, rawSel, rawArgs.length);
    const args = rawArgs.map(unwrap);

    if (obj.__class === "STUIStatusBarDualCellularSignalView" && sel === "activeColor") {
      stats.dualActiveColorCalls++;
      errors.push("Called activeColor on STUIStatusBarDualCellularSignalView!");
    }

    const fn =
      (Object.prototype.hasOwnProperty.call(obj.__methods, sel) && obj.__methods[sel]) ||
      defaultMethods(obj)[sel];
    if (!fn) {
      const msg = `<${obj.__class}> has no method ${sel}`;
      stats.invalidSelectorCalls.push(msg);
      throw new Error(msg);
    }
    const res = fn(...args);
    return wrap(res);
  }

  // Always return a fresh Proxy for every ObjC object (matching Script.m's obj_to_js)
  function wrap(val) {
    if (val === null || val === undefined) return val;
    if (typeof val !== "object") return val;
    if (val.__ptrKind) return val; // opaque JSPtr stays as-is
    if (Array.isArray(val)) return val.map(wrap);
    if (!("__oid" in val)) return val;

    return new Proxy(
      { __rawObj: val },
      {
        get(t, k) {
          if (k === "__rawObj") return val;
          if (k === "__h") return val;
          if (k === "call") return (s, ...a) => callRaw(val, s, a);
          if (k === "toString" || k === Symbol.toPrimitive) return () => String(callRaw(val, "description", []));
          if (typeof k !== "string" || k === "then" || k === "toJSON") return undefined;
          return (...a) => callRaw(val, k, a);
        },
      }
    );
  }

  // ---------------- Mock UIKit / CoreAnimation / SpringBoard Classes ----------------
  function makeColorObj(r, g, b, a = 1, space = "UIExtendedSRGBColorSpace") {
    const desc =
      space === "UIExtendedGrayColorSpace"
        ? `UIExtendedGrayColorSpace ${r} ${a}`
        : `${space} ${r} ${g} ${b} ${a}`;
    const c = makeObj(
      "UIColor",
      {
        CGColor: () => makeOpaquePtr("CGColor", { r, g, b, a }),
        "getRed:green:blue:alpha:": () => {
          throw new Error("UIColor getRed:green:blue:alpha: out-pointer is unsupported in jinsb JS!");
        },
        description: () => desc,
      },
      { r, g, b, a, space }
    );
    return c;
  }

  function makeCIColorObj(uiColor) {
    const p = uiColor.__props;
    return makeObj(
      "CIColor",
      {
        red: () => p.r,
        green: () => p.g,
        blue: () => p.b,
        alpha: () => p.a,
      },
      { r: p.r, g: p.g, b: p.b, a: p.a }
    );
  }

  function makePathObj(ops = []) {
    const pathObj = makeObj(
      "UIBezierPath",
      {
        "moveToPoint:": (pt) => ops.push({ op: "move", pt }),
        "addLineToPoint:": (pt) => ops.push({ op: "line", pt }),
        "addCurveToPoint:controlPoint1:controlPoint2:": (pt, c1, c2) => ops.push({ op: "curve", pt, c1, c2 }),
        "addArcWithCenter:radius:startAngle:endAngle:clockwise:": (center, radius, startAngle, endAngle, clockwise) =>
          ops.push({ op: "arc", center, radius, startAngle, endAngle, clockwise }),
        closePath: () => ops.push({ op: "close" }),
        "appendPath:": (other) => {
          for (const op of other.__props.ops) ops.push(op);
        },
        CGPath: () => makeOpaquePtr("CGPath", { ops: ops.slice() }),
      },
      { ops }
    );
    return pathObj;
  }

  function makeLayerObj(className = "CALayer") {
    const props = {
      sublayers: [],
      mask: null,
      path: null,
      strokeColor: null,
      fillColor: null,
      lineWidth: 1,
      lineCap: "butt",
      hidden: false,
      actions: null,
    };
    return makeObj(
      className,
      {
        mask: () => props.mask,
        "addSublayer:": (l) => props.sublayers.push(l),
        sublayers: () => props.sublayers.slice(),
        "setPath:": (cgPath) => {
          assert.equal(cgPath?.__ptrKind, "CGPath", "setPath: must receive an opaque CGPath JSPtr");
          stats.setPathCalls++;
          props.path = cgPath;
        },
        path: () => props.path,
        "setStrokeColor:": (cgColor) => {
          if (cgColor !== null) {
            assert.equal(cgColor?.__ptrKind, "CGColor", "setStrokeColor: must receive CGColor JSPtr or null");
          }
          props.strokeColor = cgColor;
        },
        "setFillColor:": (cgColor) => {
          if (cgColor !== null) {
            assert.equal(cgColor?.__ptrKind, "CGColor", "setFillColor: must receive CGColor JSPtr or null");
          }
          props.fillColor = cgColor;
        },
        "setLineWidth:": (w) => {
          props.lineWidth = w;
        },
        "setLineCap:": (cap) => {
          props.lineCap = cap;
        },
        "setHidden:": (h) => {
          props.hidden = !!h;
        },
        isHidden: () => props.hidden,
        "setActions:": (act) => {
          props.actions = act;
        },
        actions: () => props.actions,
      },
      props
    );
  }

  function makeViewObj(className, initProps = {}, extraMethods = {}) {
    const props = {
      frame: initProps.frame || [0, 0, 0, 0],
      bounds: initProps.bounds || [0, 0, (initProps.frame || [0, 0, 0, 0])[2], (initProps.frame || [0, 0, 0, 0])[3]],
      subviews: [],
      superview: null,
      window: initProps.window !== undefined ? initProps.window : null,
      hidden: !!initProps.hidden,
      alpha: initProps.alpha !== undefined ? initProps.alpha : 1,
      transform: initProps.transform ? initProps.transform.slice() : [1, 0, 0, 1, 0, 0],
      tag: initProps.tag || 0,
      opaque: initProps.opaque !== undefined ? initProps.opaque : true,
      userInteractionEnabled: initProps.userInteractionEnabled !== undefined ? initProps.userInteractionEnabled : true,
      clipsToBounds: false,
      backgroundColor: initProps.backgroundColor || null,
      layer: makeLayerObj("CALayer"),
      text: initProps.text !== undefined ? initProps.text : "",
      textColor: initProps.textColor || null,
      font: initProps.font || null,
      textAlignment: 0,
      numberOfLines: 1,
      adjustsFontSizeToFitWidth: false,
      minimumScaleFactor: 1,
      ...initProps,
    };

    const view = makeObj(
      className,
      {
        subviews: () => props.subviews.slice(),
        superview: () => props.superview,
        window: () => props.window || (props.superview ? callRaw(props.superview, "window", []) : null),
        "addSubview:": (child) => {
          if (child.__props.superview && child.__props.superview !== view) {
            const old = child.__props.superview.__props.subviews;
            const idx = old.indexOf(child);
            if (idx >= 0) old.splice(idx, 1);
          }
          if (!props.subviews.includes(child)) props.subviews.push(child);
          child.__props.superview = view;
        },
        removeFromSuperview: () => {
          if (props.superview) {
            const arr = props.superview.__props.subviews;
            const idx = arr.indexOf(view);
            if (idx >= 0) arr.splice(idx, 1);
            props.superview = null;
          }
        },
        "bringSubviewToFront:": (child) => {
          const idx = props.subviews.indexOf(child);
          if (idx >= 0) {
            props.subviews.splice(idx, 1);
            props.subviews.push(child);
          }
        },
        frame: () => props.frame.slice(),
        "setFrame:": (f) => {
          props.frame = f.slice();
          props.bounds = [0, 0, f[2], f[3]];
        },
        bounds: () => props.bounds.slice(),
        "convertRect:toView:": (rect, target) => {
          // Simple additive translation across ancestors up to target
          let ox = 0;
          let oy = 0;
          let cur = view;
          while (cur && cur !== target) {
            ox += cur.__props.frame[0];
            oy += cur.__props.frame[1];
            cur = cur.__props.superview;
          }
          return [rect[0] + ox, rect[1] + oy, rect[2], rect[3]];
        },
        "convertPoint:fromView:": (pt, source) => {
          // Inverse of convertRect:toView: from window/screen (source == null) into view's local space
          let ox = 0;
          let oy = 0;
          let cur = view;
          while (cur && cur !== source) {
            ox += cur.__props.frame[0];
            oy += cur.__props.frame[1];
            cur = cur.__props.superview;
          }
          return [pt[0] - ox, pt[1] - oy];
        },
        isHidden: () => props.hidden,
        "setHidden:": (h) => {
          props.hidden = !!h;
        },
        alpha: () => props.alpha,
        "setAlpha:": (a) => {
          props.alpha = a;
        },
        transform: () => props.transform.slice(),
        "setTransform:": (tr) => {
          props.transform = tr.slice();
        },
        tag: () => props.tag,
        "setTag:": (t) => {
          props.tag = t;
        },
        "setOpaque:": (o) => {
          props.opaque = !!o;
        },
        "setUserInteractionEnabled:": (u) => {
          props.userInteractionEnabled = !!u;
        },
        "setClipsToBounds:": (c) => {
          props.clipsToBounds = !!c;
        },
        autoresizingMask: () => props.autoresizingMask || 0,
        "setAutoresizingMask:": (m) => {
          props.autoresizingMask = m;
        },
        backgroundColor: () => props.backgroundColor,
        "setBackgroundColor:": (c) => {
          props.backgroundColor = c;
        },
        layer: () => props.layer,
        text: () => props.text,
        "setText:": (t) => {
          props.text = t;
        },
        textColor: () => props.textColor,
        "setTextColor:": (c) => {
          props.textColor = c;
        },
        font: () => props.font,
        "setFont:": (f) => {
          props.font = f;
        },
        "setTextAlignment:": (a) => {
          props.textAlignment = a;
        },
        "setNumberOfLines:": (n) => {
          props.numberOfLines = n;
        },
        "setAdjustsFontSizeToFitWidth:": (b) => {
          props.adjustsFontSizeToFitWidth = !!b;
        },
        "setMinimumScaleFactor:": (f) => {
          props.minimumScaleFactor = f;
        },
        "sizeThatFits:": (sz) => {
          const fs = props.font ? props.font.__props.size : 12;
          return [Math.min(sz[0], Math.max(10, props.text.length * fs * 0.62)), Math.min(sz[1], fs * 1.15)];
        },
        ...extraMethods,
      },
      props
    );
    return view;
  }

  let txDepth = 0;
  const txBalance = { begins: 0, commits: 0 };

  const classes = {
    UIColor: makeObj("UIColorClass", {
      "colorWithRed:green:blue:alpha:": (r, g, b, a) => makeColorObj(r, g, b, a),
      "colorWithWhite:alpha:": (w, a) => makeColorObj(w, w, w, a, "UIExtendedGrayColorSpace"),
      clearColor: () => makeColorObj(0, 0, 0, 0, "UIExtendedGrayColorSpace"),
      whiteColor: () => makeColorObj(1, 1, 1, 1, "UIExtendedGrayColorSpace"),
      blackColor: () => makeColorObj(0, 0, 0, 1, "UIExtendedGrayColorSpace"),
    }),
    CIColor: makeObj("CIColorClass", {
      alloc: () =>
        makeObj("CIColorAlloc", {
          "initWithColor:": (uiColor) => makeCIColorObj(uiColor),
        }),
    }),
    UIBezierPath: makeObj("UIBezierPathClass", {
      bezierPath: () => makePathObj([]),
      "bezierPathWithArcCenter:radius:startAngle:endAngle:clockwise:": (center, radius, startAngle, endAngle, clockwise) =>
        makePathObj([{ op: "arc", center, radius, startAngle, endAngle, clockwise }]),
      "bezierPathWithOvalInRect:": (rect) => makePathObj([{ op: "oval", rect }]),
    }),
    CAShapeLayer: makeObj("CAShapeLayerClass", {
      layer: () => makeLayerObj("CAShapeLayer"),
    }),
    CATransaction: makeObj("CATransactionClass", {
      begin: () => {
        txDepth++;
        txBalance.begins++;
      },
      commit: () => {
        txDepth--;
        txBalance.commits++;
      },
      "setDisableActions:": () => {},
    }),
    UIView: makeObj("UIViewClass", {
      new: () => makeViewObj("UIView"),
    }),
    UILabel: makeObj("UILabelClass", {
      new: () => makeViewObj("UILabel"),
    }),
    UIFont: makeObj("UIFontClass", {
      "boldSystemFontOfSize:": (size) => makeObj("UIFont", { pointSize: () => size }, { size, weight: "bold" }),
    }),
    UIScreen: makeObj("UIScreenClass", {
      mainScreen: () => makeObj("UIScreen", { bounds: () => [0, 0, 402, 874] }),
    }),
    NSProcessInfo: makeObj("NSProcessInfoClass", {
      processInfo: () => makeObj("NSProcessInfo", { isLowPowerModeEnabled: () => !!state.lowPower }),
    }),
    NSNull: (() => {
      const nullSingleton = makeObj("NSNull", {});
      return makeObj("NSNullClass", {
        null: () => nullSingleton,
      });
    })(),
    NSMutableDictionary: makeObj("NSMutableDictionaryClass", {
      dictionary: () => {
        const map = {};
        return makeObj(
          "NSMutableDictionary",
          {
            "setObject:forKey:": (obj, key) => {
              map[String(key)] = obj;
            },
            "objectForKey:": (key) => (Object.prototype.hasOwnProperty.call(map, String(key)) ? map[String(key)] : null),
            count: () => Object.keys(map).length,
          },
          { map }
        );
      },
    }),
    STUIStatusBar: makeObj("STUIStatusBarClass", {}),
    STUIStatusBarStringView: makeObj("STUIStatusBarStringViewClass", {}),
    CSTeachableMomentsContainerView: makeObj("CSTeachableMomentsContainerViewClass", {}),
    CSControlCenterGrabberView: makeObj("CSControlCenterGrabberViewClass", {}),
    CCUIMainViewController: makeObj("CCUIMainViewControllerClass", {}),
    SBControlCenterController: makeObj("SBControlCenterControllerClass", {
      sharedInstanceIfExists: () => wrap(sbCCController),
      sharedInstance: () => wrap(sbCCController),
    }),
    CCUIStatusBar: makeObj("CCUIStatusBarClass", {}),
    STUIStatusBar_Wrapper: makeObj("STUIStatusBar_WrapperClass", {}),
    UIApplication: makeObj("UIApplicationClass", {
      sharedApplication: () =>
        makeObj("UIApplication", {
          windows: () => [],
          connectedScenes: () => [makeObj("UIWindowScene", { windows: () => state.sceneWindows })],
        }),
    }),
    UIWindow: makeObj("UIWindowClass", {
      "allWindowsIncludingInternalWindows:onlyVisibleWindows:": () => state.allWindows,
    }),
    CCUIOverlayStatusBarPresentationProvider: makeObj("CCUIOverlayStatusBarPresentationProviderClass", {}),
    CCUIOverlaySlideUpPresentationProvider: makeObj("CCUIOverlaySlideUpPresentationProviderClass", {}),
  };

  function makeClassObj(name) {
    if (classes[name]) return classes[name];
    const c = makeObj(name + "Class", { description: () => name });
    classes[name] = c;
    return c;
  }
  classes.FBSceneManager = makeObj("FBSceneManager", {
    sharedInstance: () =>
      makeObj("FBSceneManager", {
        scenes: () =>
          makeObj("NSSet", {
            allObjects: () => state.fbScenes.slice(),
          }),
      }),
  });
  for (const [k, v] of Object.entries(classes)) {
    v.__methods.description = () => k;
  }

  // Mutable simulated environment state
  const state = {
    prefs: Object.fromEntries(PKG_JSON.prefs.filter((r) => r.key).map((r) => [r.key, r.default])),
    lowPower: opts.lowPower || false,
    bars: [],
    modernBars: [],
    sceneWindows: [],
    allWindows: [],
    apertureViews: [],
    fbScenes: [],
    teachableContainers: [],
    grabberViews: [],
  };

  const allViewsByClass = {
    STUIStatusBar: () => state.bars,
    UIStatusBar_Modern: () => state.modernBars,
    SBSystemApertureContainerView: () => state.apertureViews,
    CSTeachableMomentsContainerView: () => state.teachableContainers,
    CSControlCenterGrabberView: () => state.grabberViews,
  };

  const sandbox = {
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    JSON,
    Date,
    parseInt,
    isFinite,
    device: {
      model: opts.model || "iPhone18,1",
      system: opts.system || "27.0.1",
      width: 402,
      height: 874,
      scale: 3,
      duo: false,
    },
    cls: (name) => wrap(classes[name] || null),
    hook: (cname, sel, fn) => {
      hooks.set(cname + "|" + sel, fn);
      return true;
    },
    views: (cname) => wrap((allViewsByClass[cname] ? allViewsByClass[cname]() : []).slice()),
    after: (sec, fn) => {
      timers.push({ kind: "after", delay: sec, fn, cancelled: false });
    },
    every: (sec, fn) => {
      const t = { kind: "every", delay: sec, fn, cancelled: false };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    },
    pref: (key) => (Object.prototype.hasOwnProperty.call(state.prefs, key) ? state.prefs[key] : null),
    onPrefs: (fn) => prefHandlers.push(fn),
    onSwitch: (fn) => switchHandlers.push(fn),
    whenGone: (obj, sel, arg) => {
      const raw = unwrap(obj);
      goneCalls.push({ oid: raw.__oid, cls: raw.__class, sel, arg });
    },
    log: (...a) => logs.push(a.join(" ")),
  };

  function makeStatusBar({
    hasWindow = true,
    battery = 85,
    charging = false,
    lowPower = false,
    wifi = 3,
    wifiEnabled = true,
    cellularBars = 3,
    cellularType = 10,
    cellularEnabled = true,
    secondaryCellularBars = 1,
    secondaryCellularType = 6,
    secondaryCellularEnabled = false,
    dualSimView = false,
    airplane = false,
    includeAirplaneEntry = true,
    stockCellText = "",
    fgColor = makeColorObj(1, 1, 1, 1),
    includeStockGlyphs = true,
  } = {}) {
    const win = hasWindow ? makeViewObj("UIWindow", { frame: [0, 0, 402, 874] }) : null;
    const fg = makeViewObj("UIView", { frame: [0, 0, 402, 54], window: win });
    const sigColor = fgColor;

    const dataState = {
      battery,
      charging,
      lowPower,
      wifi,
      wifiEnabled,
      cellularBars,
      cellularType,
      cellularEnabled,
      secondaryCellularBars,
      secondaryCellularType,
      secondaryCellularEnabled,
      airplane,
      includeAirplaneEntry,
    };

    const dataObj = makeObj("STStatusBarData", {
      mainBatteryEntry: () =>
        makeObj("STStatusBarDataBatteryEntry", {
          isEnabled: () => true,
          capacity: () => dataState.battery,
          state: () => (dataState.charging ? 1 : 0),
          saverModeActive: () => dataState.lowPower,
        }),
      wifiEntry: () =>
        makeObj("STStatusBarDataIntegerEntry", {
          isEnabled: () => dataState.wifiEnabled,
          displayValue: () => dataState.wifi,
        }),
      cellularEntry: () =>
        makeObj("STStatusBarDataCellularEntry", {
          isEnabled: () => dataState.cellularEnabled,
          displayValue: () => dataState.cellularBars,
          type: () => dataState.cellularType,
        }),
      secondaryCellularEntry: () =>
        makeObj("STStatusBarDataCellularEntry", {
          isEnabled: () => dataState.secondaryCellularEnabled,
          displayValue: () => dataState.secondaryCellularBars,
          type: () => dataState.secondaryCellularType,
        }),
      ...(dataState.includeAirplaneEntry
        ? {
            airplaneModeEntry: () =>
              makeObj("STStatusBarDataEntry", {
                isEnabled: () => dataState.airplane,
              }),
          }
        : {}),
    });

    const barProps = { foregroundColor: fgColor, styleTextColor: fgColor, window: win };
    const styleAttrsObj = makeObj("STUIStatusBarStyleAttributes", {
      textColor: () => barProps.styleTextColor,
      "valueForKey:": (k) => (k === "textColor" ? barProps.styleTextColor : null),
    });
    const bar = makeViewObj(
      "STUIStatusBar",
      { frame: [0, 0, 402, 54], window: win, ...barProps },
      {
        foregroundView: () => fg,
        foregroundColor: () => barProps.foregroundColor,
        "setForegroundColor:": (c) => {
          barProps.foregroundColor = c;
        },
        styleAttributes: () => styleAttrsObj,
        currentData: () => dataObj,
        currentAggregatedData: () => dataObj,
      }
    );
    callRaw(bar, "addSubview:", [fg]);

    // Left clock label (should NOT be hidden)
    const clock = makeViewObj("STUIStatusBarStringView", {
      frame: [24, 18, 52, 20],
      text: "09:41",
      textColor: fgColor,
    });
    callRaw(fg, "addSubview:", [clock]);

    const stockViews = [];
    let signalView = null;
    let cellLabelView = null;
    if (includeStockGlyphs) {
      if (dualSimView) {
        // Specifically NO activeColor selector (Issue #65)
        signalView = makeViewObj("STUIStatusBarDualCellularSignalView", { frame: [302, 21, 20, 14] });
      } else {
        signalView = makeViewObj(
          "STUIStatusBarCellularSignalView",
          { frame: [302, 21, 18, 14], activeColor: sigColor },
          { activeColor: () => signalView.__props.activeColor }
        );
      }
      const wifiView = makeViewObj("STUIStatusBarWifiSignalView", { frame: [324, 21, 16, 13] });
      const battView = makeViewObj("STUIStatusBarBatteryView", { frame: [344, 21, 27, 13] });
      callRaw(fg, "addSubview:", [signalView]);
      callRaw(fg, "addSubview:", [wifiView]);
      callRaw(fg, "addSubview:", [battView]);
      stockViews.push(signalView, wifiView, battView);

      if (stockCellText) {
        cellLabelView = makeViewObj("STUIStatusBarStringView", {
          frame: [323, 19, 20, 15],
          text: stockCellText,
          textColor: fgColor,
        });
        callRaw(fg, "addSubview:", [cellLabelView]);
      }
    }

    return { bar, fg, clock, signalView, cellLabelView, stockViews, dataState, barProps };
  }

  function start() {
    const ctx = vm.createContext(sandbox);
    vm.runInContext(TWEAK_SRC, ctx, { filename: "jinsb://com.antigravity.duocluster/tweak.js" });
  }

  function triggerDataUpdate(bar) {
    const fn = hooks.get("STUIStatusBar|_updateWithAggregatedData:");
    assert.ok(fn, "_updateWithAggregatedData: hook must be installed");
    fn(wrap(bar), () => {}, null);
  }

  function triggerFgColor(bar, color) {
    const fn = hooks.get("STUIStatusBar|setForegroundColor:");
    assert.ok(fn, "setForegroundColor: hook must be installed");
    fn(
      wrap(bar),
      () => {
        bar.__props.foregroundColor = color;
      },
      wrap(color)
    );
  }

  function triggerStyleUpdate(bar, textColor) {
    const fn = hooks.get("STUIStatusBar|_updateStyleAttributes");
    assert.ok(fn, "_updateStyleAttributes hook must be installed");
    fn(wrap(bar), () => {
      bar.__props.styleTextColor = textColor;
    });
  }

  const sbCCProps = { isVisible: false };
  const sbCCController = makeObj(
    "SBControlCenterController",
    {
      isVisible: () => sbCCProps.isVisible,
      isPresented: () => sbCCProps.isVisible,
    },
    sbCCProps
  );

  const ccVCProps = { presentationState: 0 };
  const ccVC = makeObj(
    "CCUIMainViewController",
    {
      presentationState: () => ccVCProps.presentationState,
      "setPresentationState:": (st) => {
        ccVCProps.presentationState = st;
      },
    },
    ccVCProps
  );

  function triggerCCPrepare(ccStatusBar) {
    const fn = hooks.get("CCUIStatusBar|prepareForPresentation");
    assert.ok(fn, "CCUIStatusBar prepareForPresentation hook must be installed");
    fn(wrap(ccStatusBar), () => {});
  }

  function triggerCCState(nextState) {
    const fn = hooks.get("CCUIMainViewController|setPresentationState:");
    assert.ok(fn, "CCUIMainViewController setPresentationState: hook must be installed");
    sbCCProps.isVisible = Number(nextState) !== 0;
    fn(
      wrap(ccVC),
      () => {
        ccVCProps.presentationState = nextState;
      },
      nextState
    );
  }

  function triggerMoveToWindow(bar) {
    const fn = hooks.get("STUIStatusBar|didMoveToWindow");
    assert.ok(fn, "STUIStatusBar didMoveToWindow hook must be installed");
    fn(wrap(bar), () => {});
  }

  function triggerCCAppear(animated = true) {
    const fn = hooks.get("CCUIMainViewController|viewDidAppear:");
    assert.ok(fn, "CCUIMainViewController viewDidAppear: hook must be installed");
    ccVCProps.presentationState = 2;
    sbCCProps.isVisible = true;
    fn(wrap(ccVC), () => {}, animated);
  }

  function triggerCCDismiss(animated = true) {
    const fn = hooks.get("CCUIMainViewController|_endDismissalWithUUID:animated:");
    assert.ok(fn, "CC end dismissal hook must be installed");
    ccVCProps.presentationState = 0;
    sbCCProps.isVisible = false;
    fn(wrap(ccVC), () => {}, null, animated);
  }

  function triggerCCDisappear(animated = true) {
    const fn = hooks.get("CCUIMainViewController|viewDidDisappear:");
    assert.ok(fn, "CCUIMainViewController viewDidDisappear: hook must be installed");
    ccVCProps.presentationState = 0;
    sbCCProps.isVisible = false;
    fn(wrap(ccVC), () => {}, animated);
  }

  function triggerSBCCWillPresent() {
    const fn = hooks.get("SBControlCenterController|_willPresent");
    assert.ok(fn, "SBControlCenterController _willPresent hook must be installed");
    sbCCProps.isVisible = true;
    fn(wrap(sbCCController), () => {});
  }

  function triggerSBCCWillDismiss() {
    const fn = hooks.get("SBControlCenterController|_willDismiss");
    assert.ok(fn, "SBControlCenterController _willDismiss hook must be installed");
    // Note: during dismissal start, SBCC.isVisible is still true until _didDismiss!
    fn(wrap(sbCCController), () => {});
  }

  function triggerCCBeginDismissal(animated = true, interactive = true) {
    const fn = hooks.get("CCUIMainViewController|_beginDismissalAnimated:interactive:");
    assert.ok(fn, "CCUIMainViewController _beginDismissalAnimated:interactive: hook must be installed");
    ccVCProps.presentationState = 3;
    fn(wrap(ccVC), () => {}, animated, interactive);
  }

  function triggerSBCCDidDismiss() {
    const fn = hooks.get("SBControlCenterController|_didDismiss");
    assert.ok(fn, "SBControlCenterController _didDismiss hook must be installed");
    ccVCProps.presentationState = 0;
    sbCCProps.isVisible = false;
    fn(wrap(sbCCController), () => {});
  }

  function fireEveryTicks(count = 1) {
    for (let i = 0; i < count; i++) {
      for (const t of timers) {
        if (t.kind === "every" && !t.cancelled) t.fn();
      }
    }
  }

  function fireAfterTimers(maxDelay = Infinity) {
    const pending = timers.filter((t) => t.kind === "after" && !t.cancelled && t.delay <= maxDelay);
    for (const t of pending) {
      t.cancelled = true;
      t.fn();
    }
  }

  function setPrefs(patch) {
    Object.assign(state.prefs, patch);
    for (const fn of prefHandlers) fn();
  }

  function setSwitch(on) {
    for (const fn of switchHandlers) fn(on);
  }

  function getContainer(fg) {
    return fg.__props.subviews.find((v) => v.__props.tag === 0x44554f31) || null;
  }

  function getLayers(container) {
    const [backdrop, track, progress, dotInactive, dotActive, wifiInactive, wifiActive, wifiDrop, plane, bolt] =
      container.__props.layer.__props.sublayers;
    return { backdrop, track, progress, dotInactive, dotActive, wifiInactive, wifiActive, wifiDrop, plane, bolt };
  }

  function getLabels(container) {
    const [pct, net] = container.__props.subviews;
    return { pct, net };
  }

  function rgbHex(cgColor) {
    const m = cgColor.__ptrMeta;
    const h = (v) => Math.round(v * 255).toString(16).padStart(2, "0");
    return "#" + h(m.r) + h(m.g) + h(m.b);
  }

  function makeFBScene({ identifier, isForeground = true, statusBarStyle = 0, userInterfaceStyle = 0 } = {}) {
    const settings = makeObj("FBSSceneSettings", {
      isForeground: () => !!isForeground,
      userInterfaceStyle: () => userInterfaceStyle,
    });
    const clientSettings = makeObj("UIApplicationSceneClientSettings", {
      statusBarStyle: () => statusBarStyle,
      userInterfaceStyle: () => userInterfaceStyle,
    });
    return makeObj("FBScene", {
      identifier: () => identifier || "",
      settings: () => settings,
      clientSettings: () => clientSettings,
    });
  }

  return {
    state,
    logs,
    goneCalls,
    errors,
    stats,
    hooks,
    timers,
    txBalance,
    makeColorObj,
    makeViewObj,
    makeStatusBar,
    makeFBScene,
    start,
    triggerDataUpdate,
    triggerFgColor,
    triggerStyleUpdate,
    triggerMoveToWindow,
    sbCCProps,
    triggerCCPrepare,
    triggerCCState,
    triggerCCAppear,
    triggerCCDismiss,
    triggerCCDisappear,
    triggerSBCCWillPresent,
    triggerSBCCWillDismiss,
    triggerCCBeginDismissal,
    triggerSBCCDidDismiss,
    fireEveryTicks,
    fireAfterTimers,
    setPrefs,
    setSwitch,
    getContainer,
    getLayers,
    getLabels,
    rgbHex,
  };
}

test("1. Startup scan renders DuoCluster on iPhone 17 Pro, hides stock glyphs, registers whenGone", () => {
  const h = createJinsbHarness();
  const sb = h.makeStatusBar({ battery: 85, wifi: 3, cellularBars: 3 });
  h.state.bars.push(sb.bar);
  h.start();

  assert.equal(h.errors.length, 0);
  assert.equal(h.stats.invalidSelectorCalls.length, 0);
  assert.equal(h.txBalance.begins, h.txBalance.commits, "CATransaction begin/commit must balance");

  // Stock glyphs hidden, clock untouched
  assert.equal(sb.clock.__props.hidden, false);
  for (const sv of sb.stockViews) {
    assert.equal(sv.__props.hidden, true);
    assert.ok(
      h.goneCalls.some((g) => g.oid === sv.__oid && g.sel === "setHidden:" && g.arg === 0),
      `whenGone restore missing for ${sv.__class}`
    );
  }

  const c = h.getContainer(sb.fg);
  assert.ok(c, "DuoCluster container must be added");
  assert.equal(c.__props.hidden, false);
  assert.equal(c.__props.userInteractionEnabled, false);
  assert.ok(
    h.goneCalls.some((g) => g.oid === c.__oid && g.sel === "setHidden:" && g.arg === 1),
    "whenGone hide missing for DuoCluster container"
  );

  // Frame centered between Dynamic Island right (201+63=264) and screen right (402) => cx = 333.0, sz = 26
  const [fx, fy, fw, fh] = c.__props.frame;
  assert.equal(fw, 26);
  assert.equal(fh, 26);
  assert.ok(Math.abs(fx + fw / 2 - 333.0) <= 0.5, `unexpected center X: ${fx + fw / 2}`);
  assert.ok(Math.abs(fy + fh / 2 - 26.5) <= 1.5, `unexpected center Y: ${fy + fh / 2}`);

  const L = h.getLayers(c);
  const LB = h.getLabels(c);
  assert.equal(L.track.__props.hidden, false);
  assert.equal(L.progress.__props.hidden, false);
  assert.equal(h.rgbHex(L.progress.__props.strokeColor), "#34c759");
  assert.equal(LB.pct.__props.hidden, false);
  assert.equal(LB.pct.__props.text, "85");
  assert.equal(L.bolt.__props.hidden, true);
  assert.equal(L.wifiActive.__props.hidden, false);
  assert.equal(L.wifiDrop.__props.hidden, false);
  assert.equal(L.plane.__props.hidden, true);
  assert.equal(LB.net.__props.hidden, true);

  // 3 active dots + 1 inactive dot
  assert.equal(L.dotActive.__props.path.__ptrMeta.ops.length, 3);
  assert.equal(L.dotInactive.__props.path.__ptrMeta.ops.length, 1);
});

test("2. Dual-SIM (no activeColor selector) never throws or spams logs and honors simMode", () => {
  const h = createJinsbHarness();
  const sb = h.makeStatusBar({
    dualSimView: true,
    cellularEnabled: true,
    cellularBars: 1,
    secondaryCellularEnabled: true,
    secondaryCellularBars: 4,
    wifi: 2,
  });
  h.state.bars.push(sb.bar);
  h.start();

  assert.equal(h.stats.dualActiveColorCalls, 0, "must never call activeColor on DualCellularSignalView");
  assert.equal(h.errors.length, 0);
  const c = h.getContainer(sb.fg);
  // Primary mode => 1 bar
  assert.equal(h.getLayers(c).dotActive.__props.path.__ptrMeta.ops.length, 1);

  h.setPrefs({ simMode: "副卡优先 / Secondary" });
  assert.equal(h.getLayers(c).dotActive.__props.path.__ptrMeta.ops.length, 4);

  h.setPrefs({ simMode: "取较强信号 / Strongest" });
  assert.equal(h.getLayers(c).dotActive.__props.path.__ptrMeta.ops.length, 4);

  sb.dataState.cellularBars = 3;
  sb.dataState.secondaryCellularBars = 2;
  h.fireEveryTicks(1);
  assert.equal(h.getLayers(c).dotActive.__props.path.__ptrMeta.ops.length, 3);
});

test("3. Charging green+bolt, Low Power yellow, and <=20% red battery colors", () => {
  const h = createJinsbHarness();
  const sb = h.makeStatusBar({ battery: 60, charging: true });
  h.state.bars.push(sb.bar);
  h.start();

  const c = h.getContainer(sb.fg);
  const L = h.getLayers(c);
  const LB = h.getLabels(c);
  assert.equal(h.rgbHex(L.progress.__props.strokeColor), "#34c759");
  assert.equal(L.bolt.__props.hidden, false);
  assert.equal(LB.pct.__props.hidden, true, "charging with showBolt must hide percentage digits");

  // Turn off bolt switch => percentage digits reappear
  h.setPrefs({ showBolt: false });
  assert.equal(L.bolt.__props.hidden, true);
  assert.equal(LB.pct.__props.hidden, false);
  assert.equal(LB.pct.__props.text, "60");
  h.setPrefs({ showBolt: true });
  assert.equal(L.bolt.__props.hidden, false);
  assert.equal(LB.pct.__props.hidden, true);

  // Low power mode (unplugged) => percentage digits reappear
  sb.dataState.charging = false;
  sb.dataState.lowPower = true;
  h.fireEveryTicks(1);
  assert.equal(h.rgbHex(L.progress.__props.strokeColor), "#ffcc00");
  assert.equal(L.bolt.__props.hidden, true);
  assert.equal(LB.pct.__props.hidden, false);

  // <= 20% normal mode
  sb.dataState.lowPower = false;
  sb.dataState.battery = 18;
  h.fireEveryTicks(1);
  assert.equal(h.rgbHex(L.progress.__props.strokeColor), "#ff3b30");
});

test("4. Cellular-only mode shows stock 5GA label and falls back to cellularEntry.type", () => {
  const h = createJinsbHarness();
  const sb = h.makeStatusBar({
    wifiEnabled: false,
    wifi: -1,
    cellularEnabled: true,
    cellularBars: 4,
    cellularType: 10,
    stockCellText: "5GA",
  });
  h.state.bars.push(sb.bar);
  h.start();

  const c = h.getContainer(sb.fg);
  const L = h.getLayers(c);
  const LB = h.getLabels(c);
  assert.equal(L.wifiActive.__props.hidden, true);
  assert.equal(L.wifiDrop.__props.hidden, true);
  assert.equal(LB.net.__props.hidden, false);
  assert.equal(LB.net.__props.text, "5GA");

  // Clear stock string to test cellularEntry.type fallback (10 -> "5G")
  sb.cellLabelView.__props.text = "";
  h.fireEveryTicks(1);
  assert.equal(LB.net.__props.text, "5G");
});

test("5. Airplane mode shows plane silhouette and dims all 4 dots", () => {
  const h = createJinsbHarness();
  const sb = h.makeStatusBar({
    wifiEnabled: false,
    wifi: -1,
    cellularEnabled: false,
    cellularBars: 3,
    airplane: true,
  });
  h.state.bars.push(sb.bar);
  h.start();

  const c = h.getContainer(sb.fg);
  const L = h.getLayers(c);
  const LB = h.getLabels(c);
  assert.equal(L.plane.__props.hidden, false);
  assert.equal(L.wifiActive.__props.hidden, true);
  assert.equal(LB.net.__props.hidden, true);
  assert.equal(L.dotActive.__props.hidden, true);
  assert.equal(L.dotInactive.__props.path.__ptrMeta.ops.length, 4);
});

test("6. Adaptive light/dark switch via setForegroundColor: and _updateStyleAttributes (Issue #82)", () => {
  const h = createJinsbHarness();
  const white = h.makeColorObj(1, 1, 1, 1);
  const black = h.makeColorObj(0, 0, 0, 1);
  const sb = h.makeStatusBar({ dualSimView: true, fgColor: white });
  h.state.bars.push(sb.bar);
  h.start();

  const c = h.getContainer(sb.fg);
  const L = h.getLayers(c);
  const LB = h.getLabels(c);
  assert.equal(h.rgbHex(L.dotActive.__props.fillColor), "#ffffff");
  assert.ok(Math.abs(L.track.__props.strokeColor.__ptrMeta.a - 0x55 / 255) < 0.01);

  // Switch bar to black (light background app) — async debounced
  h.triggerFgColor(sb.bar, black);
  h.fireAfterTimers();
  assert.equal(h.rgbHex(L.dotActive.__props.fillColor), "#000000");
  assert.equal(LB.pct.__props.textColor.__props.r, 0);
  assert.ok(Math.abs(L.track.__props.strokeColor.__ptrMeta.a - 0x38 / 255) < 0.01);

  // Switch back to white via STUIStatusBar._updateStyleAttributes
  sb.barProps.styleTextColor = white;
  h.triggerStyleUpdate(sb.bar, white);
  h.fireAfterTimers();
  assert.equal(h.rgbHex(L.dotActive.__props.fillColor), "#ffffff");
});

test("7. Diff-keyed render cache performs zero setPath: calls when state is unchanged", () => {
  const h = createJinsbHarness();
  const sb = h.makeStatusBar({ battery: 72, wifi: 3, cellularBars: 2 });
  h.state.bars.push(sb.bar);
  h.start();

  const baseline = h.stats.setPathCalls;
  assert.ok(baseline > 0, "initial render must draw layers");

  for (let i = 0; i < 5; i++) {
    h.triggerDataUpdate(sb.bar);
    h.fireAfterTimers();
    h.fireEveryTicks(1);
  }
  assert.equal(h.stats.setPathCalls, baseline, "unchanged state must not redraw any CGPath");
});

test("8. onSwitch(false)/(true) cleanly restores stock glyphs and Lock Screen CC grabber", () => {
  const h = createJinsbHarness();
  const sb = h.makeStatusBar();
  const grabber = h.makeViewObj("UIView", { frame: [340, 50, 40, 4] });
  const teachable = h.makeViewObj(
    "CSTeachableMomentsContainerView",
    { frame: [0, 0, 402, 874] },
    { controlCenterGrabberContainerView: () => grabber }
  );
  h.state.bars.push(sb.bar);
  h.state.teachableContainers.push(teachable);

  h.start();
  h.setPrefs({ hideLSGrabber: true });

  const c = h.getContainer(sb.fg);
  assert.equal(c.__props.hidden, false);
  assert.equal(grabber.__props.hidden, true);
  assert.ok(sb.stockViews.every((v) => v.__props.hidden === true));

  h.setSwitch(false);
  assert.equal(c.__props.hidden, true);
  assert.equal(grabber.__props.hidden, false);
  assert.ok(sb.stockViews.every((v) => v.__props.hidden === false));

  h.setSwitch(true);
  assert.equal(c.__props.hidden, false);
  assert.equal(grabber.__props.hidden, true);
  assert.ok(sb.stockViews.every((v) => v.__props.hidden === true));
});

test("9. Orphan DUO_TAG container is cleaned up and inactive duplicate bar stays hidden", () => {
  const h = createJinsbHarness();
  const activeBar = h.makeStatusBar({ includeStockGlyphs: true });
  const orphan = h.makeViewObj("UIView", { tag: 0x44554f31, frame: [0, 0, 20, 20] });
  activeBar.fg.__props.subviews.push(orphan);
  orphan.__props.superview = activeBar.fg;

  const ccBar = h.makeStatusBar({ includeStockGlyphs: false });
  h.state.bars.push(activeBar.bar, ccBar.bar);

  h.start();

  const matchingTags = activeBar.fg.__props.subviews.filter((v) => v.__props.tag === 0x44554f31);
  assert.equal(matchingTags.length, 1, "orphan DUO_TAG view must be removed and replaced by exactly one container");
  assert.equal(matchingTags[0].__props.hidden, false);

  const ccContainer = h.getContainer(ccBar.fg);
  assert.ok(ccContainer);
  assert.equal(ccContainer.__props.hidden, true, "inactive status bar must keep DuoCluster hidden");
});

test("10. Control Center CCUIStatusBar keeps ring on compact-trailing copy for native crossfade, restores expanded bar, and prevents dismissal flash", () => {
  const h = createJinsbHarness();
  const white = h.makeColorObj(1, 1, 1, 1);
  const black = h.makeColorObj(0, 0, 0, 1);

  const mainBar = h.makeStatusBar({ battery: 55, fgColor: black, dualSimView: true });

  const compactTrailingBar = h.makeStatusBar({
    hasWindow: false,
    battery: 55,
    fgColor: black,
    dualSimView: true,
    includeStockGlyphs: false,
  });
  compactTrailingBar.bar.__methods["setFrame:"]([0, 0, 303, 54]);
  compactTrailingBar.fg.__methods["setFrame:"]([0, 0, 303, 54]);
  const cSim = h.makeViewObj("STUIStatusBarDualCellularSignalView", { frame: [219, 21, 20, 14] });
  const cWifi = h.makeViewObj("STUIStatusBarWifiSignalView", { frame: [241, 21, 16, 13] });
  const cBatt = h.makeViewObj("STUIStatusBarBatteryView", { frame: [261, 21, 27, 13] });
  compactTrailingBar.fg.__methods["addSubview:"](cSim);
  compactTrailingBar.fg.__methods["addSubview:"](cWifi);
  compactTrailingBar.fg.__methods["addSubview:"](cBatt);
  const compactWrapper = h.makeViewObj(
    "STUIStatusBar_Wrapper",
    { frame: [83, 0, 303, 54] },
    { statusBar: () => compactTrailingBar.bar, mode: () => 0 }
  );
  compactWrapper.__methods["addSubview:"](compactTrailingBar.bar);

  const expandedBar = h.makeStatusBar({
    hasWindow: false,
    battery: 55,
    fgColor: white,
    dualSimView: true,
    includeStockGlyphs: false,
  });
  expandedBar.bar.__methods["setFrame:"]([0, 0, 354, 54]);
  expandedBar.fg.__methods["setFrame:"]([0, 0, 354, 54]);
  const leftSim = h.makeViewObj("STUIStatusBarDualCellularSignalView", { frame: [0, 21, 20, 14] });
  const carrier = h.makeViewObj("STUIStatusBarStringView", {
    frame: [24, 19, 48, 15],
    text: "中国电信",
    textColor: white,
  });
  const rightWifi = h.makeViewObj("STUIStatusBarWifiSignalView", { frame: [296, 21, 16, 13] });
  const rightBatt = h.makeViewObj("STUIStatusBarBatteryView", { frame: [316, 21, 27, 13] });
  expandedBar.fg.__methods["addSubview:"](leftSim);
  expandedBar.fg.__methods["addSubview:"](carrier);
  expandedBar.fg.__methods["addSubview:"](rightWifi);
  expandedBar.fg.__methods["addSubview:"](rightBatt);
  const expandedWrapper = h.makeViewObj(
    "STUIStatusBar_Wrapper",
    { frame: [24, 0, 354, 54] },
    { statusBar: () => expandedBar.bar, mode: () => 1 }
  );
  expandedWrapper.__methods["addSubview:"](expandedBar.bar);

  const ccStatusBar = h.makeViewObj(
    "CCUIStatusBar",
    { frame: [0, 0, 402, 54] },
    { expandedStatusBar: () => expandedWrapper }
  );
  ccStatusBar.__methods["addSubview:"](compactWrapper);
  ccStatusBar.__methods["addSubview:"](expandedWrapper);

  // Only mainBar is in SpringBoard windows at startup (CC window is hidden/offscreen)
  h.state.bars.push(mainBar.bar);
  h.start();

  assert.equal(h.errors.length, 0);
  assert.ok(h.logs.some((l) => l.includes("moveWin")), "startup log should report STUIStatusBar lifecycle hooks");
  assert.equal(h.hooks.has("SBControlCenterController|_willPresent"), false, "no CC global-toggle hook storm");
  assert.equal(h.hooks.has("CCUIMainViewController|setPresentationState:"), false, "no CC presentationState toggle storm");

  // 1) mainBar (non-CC) AND compactTrailingBar (isCCBar=true(C)) BOTH get showRing=1 with matching screen-absolute X anchor;
  // ONLY expandedBar (isCCBar=true(E)) stays 100% native!
  const mainContainer = h.getContainer(mainBar.fg);
  assert.equal(mainContainer.__props.hidden, false);
  assert.ok(mainBar.stockViews.every((v) => v.__props.hidden === true));

  h.triggerFgColor(compactTrailingBar.bar, black);
  h.triggerStyleUpdate(expandedBar.bar, white);
  h.fireAfterTimers();
  assert.equal(mainContainer.__props.hidden, false, "non-CC mainBar must stay showRing=1 while CC is open");
  assert.ok(mainBar.stockViews.every((v) => v.__props.hidden === true), "invariant: non-CC native glyphs stay hidden while ring is armed");

  const compactContainer = h.getContainer(compactTrailingBar.fg);
  assert.ok(compactContainer && compactContainer.__props.hidden === false, "isCCBar=true(C) compact bar MUST show DuoCluster ring");
  assert.equal(cSim.__props.hidden, true, "isCCBar=true(C) stock signal hidden");
  assert.equal(cWifi.__props.hidden, true, "isCCBar=true(C) stock wifi hidden");
  assert.equal(cBatt.__props.hidden, true, "isCCBar=true(C) stock battery hidden");

  const mainScreenCX = mainContainer.__props.frame[0] + mainContainer.__props.frame[2] / 2;
  const compactScreenCX = 83 + compactContainer.__props.frame[0] + compactContainer.__props.frame[2] / 2;
  assert.equal(compactScreenCX, mainScreenCX, `CC(C) screen CX (${compactScreenCX}) must match Home CX (${mainScreenCX})`);

  const expandedContainer = h.getContainer(expandedBar.fg);
  assert.ok(!expandedContainer || expandedContainer.__props.hidden === true, "isCCBar=true(E) expanded bar must NEVER show ring");
  assert.equal(leftSim.__props.hidden, false);
  assert.equal(carrier.__props.hidden, false);
  assert.equal(rightWifi.__props.hidden, false);
  assert.equal(rightBatt.__props.hidden, false);

  // 2) Styling on expandedBar stays isolated from mainBar tint
  expandedBar.barProps.styleTextColor = white;
  h.triggerStyleUpdate(expandedBar.bar, white);
  h.fireAfterTimers();
  assert.equal(h.rgbHex(h.getLayers(mainContainer).dotActive.__props.fillColor), "#000000");
});

test("11. Control Center keep-right mode preserves left dual-SIM glyphs and keeps ring on right", () => {
  const h = createJinsbHarness();
  const sb = h.makeStatusBar({ battery: 55, wifi: 3, cellularBars: 3, dualSimView: true, includeStockGlyphs: false });
  const leftSim = h.makeViewObj("STUIStatusBarDualCellularSignalView", { frame: [24, 21, 20, 14] });
  const carrierLbl = h.makeViewObj("STUIStatusBarStringView", {
    frame: [48, 19, 48, 15],
    text: "中国电信",
    textColor: h.makeColorObj(1, 1, 1, 1),
  });
  const rightWifi = h.makeViewObj("STUIStatusBarWifiSignalView", { frame: [324, 21, 16, 13] });
  const rightBatt = h.makeViewObj("STUIStatusBarBatteryView", { frame: [344, 21, 27, 13] });
  sb.fg.__methods["addSubview:"](leftSim);
  sb.fg.__methods["addSubview:"](carrierLbl);
  sb.fg.__methods["addSubview:"](rightWifi);
  sb.fg.__methods["addSubview:"](rightBatt);

  h.state.bars.push(sb.bar);
  h.start();

  // Initially in default expand mode, detected via leftSignal + battRect => native bar stays visible
  assert.equal(leftSim.__props.hidden, false);
  assert.equal(rightWifi.__props.hidden, false);
  assert.equal(rightBatt.__props.hidden, false);

  // Switch to keep-right mode
  h.setPrefs({ ccBehavior: "保持三合一右对齐 / Keep Ring Right" });
  assert.equal(h.errors.length, 0);
  assert.equal(leftSim.__props.hidden, false, "left-side dual-SIM glyph must stay visible");
  assert.equal(carrierLbl.__props.hidden, false, "left-side carrier label must stay visible");
  assert.equal(rightWifi.__props.hidden, true);
  assert.equal(rightBatt.__props.hidden, true);

  const c = h.getContainer(sb.fg);
  assert.ok(c);
  assert.equal(c.__props.hidden, false);
  assert.equal(c.__props.alpha, 1);
  assert.deepEqual([...c.__props.transform], [1, 0, 0, 1, 0, 0]);
  const [fx, , fw] = c.__props.frame;
  const cx = fx + fw / 2;
  assert.ok(cx > 300, `ring must stay on right side, got cx=${cx}`);
  assert.ok(Math.abs(cx - 333.0) <= 0.5, `expected cx near 333.0, got ${cx}`);
});

test("12. Color modes support Duo Style, Duo Dynamic, and Auto adaptive coloring", () => {
  const h = createJinsbHarness();
  const white = h.makeColorObj(1, 1, 1, 1);
  const black = h.makeColorObj(0, 0, 0, 1);
  const sb = h.makeStatusBar({ dualSimView: true, battery: 55, charging: false, lowPower: false, fgColor: white });
  h.state.bars.push(sb.bar);
  h.start();

  const c = h.getContainer(sb.fg);
  const L = h.getLayers(c);

  // Duo 风格 / Duo Style (default)
  assert.equal(h.rgbHex(L.progress.__props.strokeColor), "#34c759");
  sb.dataState.lowPower = true;
  h.fireEveryTicks(1);
  assert.equal(h.rgbHex(L.progress.__props.strokeColor), "#ffcc00");
  sb.dataState.lowPower = false;
  sb.dataState.battery = 18;
  h.fireEveryTicks(1);
  assert.equal(h.rgbHex(L.progress.__props.strokeColor), "#ff3b30");

  // Duo 电量变色 / Duo Dynamic
  h.setPrefs({ colorMode: "Duo 电量变色 / Duo Dynamic" });
  sb.dataState.battery = 75;
  h.fireEveryTicks(1);
  assert.equal(h.rgbHex(L.progress.__props.strokeColor), "#34c759");

  sb.dataState.battery = 40;
  h.fireEveryTicks(1);
  assert.equal(h.rgbHex(L.progress.__props.strokeColor), "#ff9f0a");

  sb.dataState.battery = 18;
  h.fireEveryTicks(1);
  assert.equal(h.rgbHex(L.progress.__props.strokeColor), "#ff3b30");

  sb.dataState.battery = 40;
  sb.dataState.charging = true;
  h.fireEveryTicks(1);
  assert.equal(h.rgbHex(L.progress.__props.strokeColor), "#34c759");

  // 自适应 / Auto
  sb.dataState.charging = false;
  sb.dataState.battery = 55;
  h.setPrefs({ colorMode: "自适应 / Auto" });
  assert.equal(h.rgbHex(L.progress.__props.strokeColor), "#ffffff");

  h.triggerFgColor(sb.bar, black);
  h.fireAfterTimers();
  assert.equal(h.rgbHex(L.progress.__props.strokeColor), "#000000");
});

test("13. Performance guard: no high-frequency UIKit hooks, no fast timers, and hooks defer all drawing asynchronously", () => {
  const h = createJinsbHarness();
  const black = h.makeColorObj(0, 0, 0, 1);
  const sb = h.makeStatusBar({ dualSimView: true, battery: 64 });
  h.state.bars.push(sb.bar);
  h.start();

  const forbidden = [
    "STUIStatusBar|layoutSubviews",
    "STUIStatusBarStringView|applyStyleAttributes:",
    "UIView|layoutSubviews",
    "UIView|hitTest:withEvent:",
    "UIView|setFrame:",
    "UIView|setAlpha:",
    "CCUIMainViewController|_beginPresentationAnimated:interactive:",
    "SBControlCenterController|_willPresent",
    "CCUIMainViewController|setPresentationState:",
  ];
  for (const key of forbidden) {
    assert.equal(h.hooks.has(key), false, `forbidden/high-frequency hook must NOT be installed: ${key}`);
  }

  const everyTimers = h.timers.filter((t) => t.kind === "every" && !t.cancelled);
  assert.ok(everyTimers.length <= 1, "at most one periodic timer should run");
  for (const t of everyTimers) {
    assert.ok(t.delay >= 3.0, `periodic timer must be >= 3s, got ${t.delay}s`);
  }

  // Hooks must not synchronously redraw while SpringBoard's main thread is blocked inside the hook
  const beforePaths = h.stats.setPathCalls;
  sb.dataState.battery = 33;
  h.triggerDataUpdate(sb.bar);
  h.triggerFgColor(sb.bar, black);
  h.triggerStyleUpdate(sb.bar, black);
  h.triggerMoveToWindow(sb.bar);
  assert.equal(h.stats.setPathCalls, beforePaths, "hooks must defer work asynchronously via after()");

  // Once after() fires, the batched update runs
  h.fireAfterTimers();
  assert.ok(h.stats.setPathCalls > beforePaths, "deferred after() flush must apply pending update");
  assert.equal(h.getLabels(h.getContainer(sb.fg)).pct.__props.text, "33");
});

test("14. Screen-absolute X anchor stays identical across Home, Lock, and App white screen (even at Offset X = -30) and prevents stock-glyph flash-back", () => {
  const h = createJinsbHarness();

  // Home Screen: full 402pt bar at x=0
  const homeBar = h.makeStatusBar({ battery: 80, dualSimView: true, includeStockGlyphs: true });

  // Lock Screen: inset bar (x=12, w=378) inside window
  const lockBar = h.makeStatusBar({ battery: 80, dualSimView: true, includeStockGlyphs: false });
  lockBar.bar.__methods["setFrame:"]([12, 0, 378, 54]);
  lockBar.fg.__methods["setFrame:"]([0, 0, 378, 54]);
  const lockBatt = h.makeViewObj("STUIStatusBarBatteryView", { frame: [332, 21, 27, 13] });
  lockBar.fg.__methods["addSubview:"](lockBatt);

  // jinsb App white splash screen: narrower inset bar (x=24, w=354) inside window
  const appBar = h.makeStatusBar({ battery: 80, dualSimView: true, includeStockGlyphs: false });
  appBar.bar.__methods["setFrame:"]([24, 0, 354, 54]);
  appBar.fg.__methods["setFrame:"]([0, 0, 354, 54]);
  const appBatt = h.makeViewObj("STUIStatusBarBatteryView", { frame: [316, 21, 27, 13] });
  appBar.fg.__methods["addSubview:"](appBatt);

  h.state.bars.push(homeBar.bar, lockBar.bar, appBar.bar);
  h.start();
  h.setPrefs({ scale: 140, offsetX: -30 });

  const cHome = h.getContainer(homeBar.fg);
  const cLock = h.getContainer(lockBar.fg);
  const cApp = h.getContainer(appBar.fg);

  const homeScreenCX = 0 + cHome.__props.frame[0] + cHome.__props.frame[2] / 2;
  const lockScreenCX = 12 + cLock.__props.frame[0] + cLock.__props.frame[2] / 2;
  const appScreenCX = 24 + cApp.__props.frame[0] + cApp.__props.frame[2] / 2;

  assert.equal(cHome.__props.autoresizingMask, 0, "container must set UIViewAutoresizingNone to prevent parent-resize shift");
  assert.equal(lockScreenCX, homeScreenCX, `Lock Screen CX (${lockScreenCX}) must match Home CX (${homeScreenCX})`);
  assert.equal(appScreenCX, homeScreenCX, `App splash CX (${appScreenCX}) must match Home CX (${homeScreenCX})`);

  // Flash-back prevention A: _updateWithAggregatedData: immediately re-hides stock glyph synchronously
  homeBar.stockViews[0].__methods["setHidden:"](false);
  h.triggerDataUpdate(homeBar.bar);
  assert.equal(homeBar.stockViews[0].__props.hidden, true, "data update must synchronously re-hide cached stock glyph");

  // Flash-back prevention B: newly inserted stock glyph view triggers full walk and gets hidden
  const freshBatt = h.makeViewObj("STUIStatusBarBatteryView", { frame: [344, 21, 27, 13] });
  homeBar.fg.__methods["addSubview:"](freshBatt);
  h.fireAfterTimers();
  assert.equal(freshBatt.__props.hidden, true, "newly inserted stock glyph must be caught via subview count check");
});

test("15. Visibility state machine enforces ringHidden !== nativeHidden, guards stale async flushes via gen, and logs transitions", () => {
  const h = createJinsbHarness();
  const homeBar = h.makeStatusBar({ battery: 82, dualSimView: true });
  const lockBar = h.makeStatusBar({ battery: 82, dualSimView: true });

  h.state.bars.push(homeBar.bar, lockBar.bar);
  h.start();

  const cHome = h.getContainer(homeBar.fg);
  const cLock = h.getContainer(lockBar.fg);

  function assertInvariant(bar, container, label) {
    const ringHidden = container.__props.hidden;
    for (const sv of bar.stockViews) {
      assert.notEqual(
        sv.__props.hidden,
        ringHidden,
        `${label}: invariant violated (ringHidden=${ringHidden}, ${sv.__class}.hidden=${sv.__props.hidden})`
      );
    }
  }

  assertInvariant(homeBar, cHome, "startup home");
  assertInvariant(lockBar, cLock, "startup lock");

  // 1) Invariant holds across data updates, deferred flushes, and unhidden stock glyph recovery with zero synchronous redraw
  const pathsBefore = h.stats.setPathCalls;
  homeBar.dataState.battery = 77;
  homeBar.stockViews[2].__methods["setHidden:"](false);
  h.triggerDataUpdate(homeBar.bar);
  assert.equal(cHome.__props.hidden, false, "non-CC Home bar stays showRing=1");
  assertInvariant(homeBar, cHome, "inline data update re-hide");
  assertInvariant(lockBar, cLock, "lock invariant");
  assert.equal(h.stats.setPathCalls, pathsBefore, "inline data hook must perform zero synchronous redraws");

  h.fireAfterTimers();
  assert.equal(cHome.__props.hidden, false, "Home ring stays armed after async flush");
  assertInvariant(homeBar, cHome, "after async flush");

  // 2) Lock <-> Home transition: detaching homeBar from window and ticking timer preserves invariant and keeps ring ready
  homeBar.bar.__props.window = null;
  h.fireEveryTicks(3);
  assert.equal(cHome.__props.hidden, false, "temporarily windowless Home bar must keep its ring ready");
  assertInvariant(homeBar, cHome, "windowless home");
  assertInvariant(lockBar, cLock, "active lock");

  // 3) Diagnostic transition logs emitted in expected format
  assert.ok(
    h.logs.some((l) => /vis \| .+ \| bar=\d+ \| showRing=[01]/.test(l)),
    "diagnostic visibility transition logs must be emitted"
  );
});

test("16. Wider offsetX (-60pt) works and zero CC global-toggle hooks are installed", () => {
  const h = createJinsbHarness();
  const homeBar = h.makeStatusBar({ battery: 88, dualSimView: true });
  const lockBar = h.makeStatusBar({ battery: 88, dualSimView: true });
  h.state.bars.push(homeBar.bar, lockBar.bar);
  h.start();

  const cHome = h.getContainer(homeBar.fg);
  const cLock = h.getContainer(lockBar.fg);
  const baseX = cHome.__props.frame[0];

  // 1) Wider offsetX (-60pt) must NOT clamp at -30pt
  h.setPrefs({ offsetX: -60 });
  assert.equal(cHome.__props.frame[0], baseX - 60, "offsetX = -60 must shift ring by -60pt");

  // 2) Zero CC global-toggle storm hooks installed; only silent _willDismiss pre-arm is present
  assert.equal(h.hooks.has("SBControlCenterController|_willPresent"), false);
  assert.equal(h.hooks.has("SBControlCenterController|_willDismiss"), true);
  assert.equal(h.hooks.has("SBControlCenterController|_didDismiss"), false);
  assert.equal(h.hooks.has("CCUIMainViewController|setPresentationState:"), false);
  assert.equal(h.hooks.has("CCUIMainViewController|viewDidDisappear:"), false);
  assert.equal(cHome.__props.hidden, false);
  assert.equal(cLock.__props.hidden, false);
});

test("17. Numeric ObjC BOOL isEqual:(1/0), UIStatusBar_Modern Home discovery, orphan recovery, and per-bar audit logs", () => {
  const h = createJinsbHarness({ numericBool: true });
  const black = h.makeColorObj(0, 0, 0, 1);

  // Lock Screen bar returned directly by views("STUIStatusBar") inside SBCoverSheetWindow
  const lockWin = h.makeViewObj("SBCoverSheetWindow", { frame: [0, 0, 402, 874] });
  const lockBar = h.makeStatusBar({ battery: 90, dualSimView: true });
  lockBar.bar.__props.window = lockWin;
  h.state.bars.push(lockBar.bar);

  // Home Screen bar ONLY exposed via UIStatusBar_Modern wrapper AND carrying an orphan DUO_TAG with pre-hidden glyphs
  const homeWin = h.makeViewObj("UIStatusBarWindow", { frame: [0, 0, 402, 874] });
  const homeBar = h.makeStatusBar({ battery: 90, dualSimView: true });
  homeBar.bar.__props.window = homeWin;
  const orphan = h.makeViewObj("UIView", { frame: [340, 15, 26, 26], tag: 0x44554f31 });
  homeBar.fg.__methods["addSubview:"](orphan);
  for (const sv of homeBar.stockViews) sv.__methods["setHidden:"](true);

  const modernWrapper = h.makeViewObj(
    "UIStatusBar_Modern",
    { frame: [0, 0, 402, 54], window: homeWin },
    { statusBar: () => homeBar.bar }
  );
  h.state.modernBars.push(modernWrapper);

  h.start();

  // Both Lock Screen and Home Screen bars must show DuoCluster ring and keep native glyphs hidden
  const cLock = h.getContainer(lockBar.fg);
  const cHome = h.getContainer(homeBar.fg);
  assert.ok(cLock && !cLock.__props.hidden, "Lock Screen ring must be visible");
  assert.ok(cHome && !cHome.__props.hidden, "Home Screen ring must be visible via UIStatusBar_Modern + orphan recovery");
  assert.ok(homeBar.stockViews.every((v) => v.__props.hidden === true), "Home Screen stock glyphs must stay hidden");

  // Repeated setForegroundColor: with numeric isEqual:(1/0) must NOT spawn duplicate bar=3,4... or rebuild container
  h.triggerFgColor(homeBar.bar, black);
  h.fireAfterTimers();
  h.triggerFgColor(homeBar.bar, black);
  h.fireAfterTimers();
  assert.equal(h.getContainer(homeBar.fg), cHome, "container must NOT be rebuilt when isEqual: returns numeric 1");
  assert.equal(
    h.logs.some((l) => /bar=3\b/.test(l)),
    false,
    "must not create duplicate bar=3 for existing Home Screen STUIStatusBar"
  );

  // Per-bar audit logs must list both Lock Screen (isLockScreen=true) and Home Screen (isLockScreen=false)
  assert.ok(
    h.logs.some((l) =>
      /bar=1 \| isLockScreen=true \| isCCBar=false \| nativeHidden=true\(3\) \| ringHidden=false \| win=SBCoverSheetWindow \| reason=startup \| vis=1/.test(
        l
      )
    ),
    "audit log must classify Lock Screen bar accurately"
  );
  assert.ok(
    h.logs.some((l) =>
      /bar=2 \| isLockScreen=false \| isCCBar=false \| nativeHidden=true\(3\) \| ringHidden=false \| win=UIStatusBarWindow \| reason=startup \| vis=1/.test(
        l
      )
    ),
    "audit log must classify Home Screen bar accurately"
  );
});

test("18. Never prunes win=nil Home/Lock/Switcher bars to showRing=0, blocks isCCBar=true, and hides dynamic 6th subview", () => {
  const h = createJinsbHarness({ numericBool: true });

  const homeWin = h.makeViewObj("SBHomeScreenWindow", { frame: [0, 0, 402, 874] });
  const homeBar = h.makeStatusBar({ battery: 86, dualSimView: true });
  homeBar.bar.__props.window = homeWin;

  // Nest stock views inside a trailing region subview (depth 2) + 2 extra items = 5 initial native glyphs
  const trailingRegion = h.makeViewObj("_UIStatusBarRegionView", { frame: [0, 0, 402, 54] });
  homeBar.fg.__methods["addSubview:"](trailingRegion);
  const extra4 = h.makeViewObj("STUIStatusBarIndicatorLocationView", { frame: [286, 21, 12, 12] });
  const extra5 = h.makeViewObj("STUIStatusBarStringView", { frame: [270, 21, 14, 12], text: "5G" });
  trailingRegion.__methods["addSubview:"](extra4);
  trailingRegion.__methods["addSubview:"](extra5);

  const ccWin = h.makeViewObj("SBControlCenterWindow", { frame: [0, 0, 402, 874] });
  const ccExpandedBar = h.makeStatusBar({ battery: 86, dualSimView: true });
  ccExpandedBar.bar.__props.window = ccWin;
  ccExpandedBar.bar.__methods.mode = () => 1;

  const ccCompactBar = h.makeStatusBar({ battery: 86, dualSimView: true });
  ccCompactBar.bar.__props.window = ccWin;
  ccCompactBar.bar.__methods.mode = () => 0;

  h.state.bars.push(homeBar.bar, ccExpandedBar.bar, ccCompactBar.bar);
  h.start();

  const cHome = h.getContainer(homeBar.fg);
  assert.equal(cHome.__props.hidden, false);
  assert.equal(extra4.__props.hidden, true);
  assert.equal(extra5.__props.hidden, true);

  // 1) Distinguish CC(E) vs CC(C): expanded bar (E) is skipped natively; compact bar (C) mounts container,
  // hides its stock glyphs, and suppresses its ring while (E) is live & visible (no overlap on power button).
  assert.ok(!h.getContainer(ccExpandedBar.fg), "isCCBar=true(E) must not mount DuoCluster container");
  assert.ok(ccExpandedBar.stockViews.every((v) => v.__props.hidden === false), "isCCBar=true(E) stays native");
  const cCompact = h.getContainer(ccCompactBar.fg);
  assert.ok(cCompact && cCompact.__props.hidden === true, "isCCBar=true(C) suppresses ring while CC(E) is expanded");
  assert.ok(ccCompactBar.stockViews.every((v) => v.__props.hidden === true), "isCCBar=true(C) stock glyphs hidden");
  // Even when CC(E) has alpha=0 (about to fade in), CC(C) stays suppressed (no alpha race!); only hidden/detached restores CC(C)
  ccExpandedBar.bar.__props.alpha = 0;
  h.fireEveryTicks(1);
  assert.equal(cCompact.__props.hidden, true, "CC(E) with alpha=0 in visible CC window must still suppress CC(C)");
  ccExpandedBar.bar.__props.hidden = true;
  h.fireEveryTicks(1);
  assert.equal(cCompact.__props.hidden, false, "isCCBar=true(C) shows DuoCluster ring when CC(E) is hidden");

  // 2) Scene switch detaches homeBar (win=nil) for 20 timer ticks (100s): must NEVER prune to showRing=0!
  homeBar.bar.__props.window = null;
  h.fireEveryTicks(20);
  assert.equal(cHome.__props.hidden, false, "temporarily win=nil SBHomeScreenWindow bar must NEVER be pruned to showRing=0");
  assert.ok(homeBar.stockViews.every((v) => v.__props.hidden === true), "stock glyphs must stay hidden while win=nil");

  // Reattaching to SBHomeScreenWindow keeps ring active seamlessly
  homeBar.bar.__props.window = homeWin;
  h.triggerMoveToWindow(homeBar.bar);
  h.fireAfterTimers();
  assert.equal(cHome.__props.hidden, false);

  // 3) Dynamic 6th native subview added inside nested trailingRegion -> immediately captured & hidden on data_update!
  const dynamic6th = h.makeViewObj("STUIStatusBarBatteryPercentView", { frame: [315, 21, 22, 12] });
  trailingRegion.__methods["addSubview:"](dynamic6th);
  h.triggerDataUpdate(homeBar.bar);
  h.fireAfterTimers();
  assert.equal(dynamic6th.__props.hidden, true, "dynamically added 6th native subview must be hidden on showRing=1");
  assert.ok(ccExpandedBar.stockViews.every((v) => v.__props.hidden === false), "isCCBar=true(E) must stay showRing=0");
});

test("19. Non-CC bars stay showRing=1 continuously with SBStatusBarWindow priority, and detached win=nil pool is capped without showRing=0", () => {
  const h = createJinsbHarness({ numericBool: true });

  // SBStatusBarWindow (highest priority)
  const sbWin = h.makeViewObj("SBStatusBarWindow", { frame: [0, 0, 402, 874] });
  const mainBar = h.makeStatusBar({ battery: 92, dualSimView: true });
  mainBar.bar.__props.window = sbWin;

  // SBCoverSheetWindow
  const lockWin = h.makeViewObj("SBCoverSheetWindow", { frame: [0, 0, 402, 874] });
  const lockBar = h.makeStatusBar({ battery: 92, dualSimView: true });
  lockBar.bar.__props.window = lockWin;

  // SBControlCenterWindow expanded bar (E) (must stay showRing=0 always)
  const ccWin = h.makeViewObj("SBControlCenterWindow", { frame: [0, 0, 402, 874] });
  const ccBar = h.makeStatusBar({ battery: 92, dualSimView: true });
  ccBar.bar.__props.window = ccWin;
  ccBar.bar.__methods.mode = () => 1;

  h.state.bars.push(lockBar.bar, mainBar.bar, ccBar.bar);
  h.start();

  const cMain = h.getContainer(mainBar.fg);
  const cLock = h.getContainer(lockBar.fg);
  assert.equal(cMain.__props.hidden, false);
  assert.equal(cLock.__props.hidden, false);
  assert.ok(!h.getContainer(ccBar.fg), "CC expanded bar (E) must never mount container");
  assert.ok(ccBar.stockViews.every((v) => v.__props.hidden === false), "SBControlCenterWindow expanded bar (E) stays 100% native");

  // Spawn 8 historical detached win=nil non-CC bars to simulate prearm_pool growth
  const detachedBars = [];
  for (let i = 0; i < 8; i++) {
    const db = h.makeStatusBar({ battery: 92, dualSimView: true });
    db.bar.__props.window = null;
    detachedBars.push(db);
    h.triggerDataUpdate(db.bar);
  }
  h.fireAfterTimers();
  const detachedContainers = detachedBars.map((db) => h.getContainer(db.fg));
  assert.ok(detachedContainers.every((c) => c && c.__props.hidden === false), "detached pool bars start pre-armed");

  // Timer tick prunes excess detached win=nil non-CC bars to <=4 WITHOUT writing showRing=0 to any dropped bar!
  h.fireEveryTicks(1);
  assert.ok(detachedContainers.every((c) => c.__props.hidden === false), "dropping excess pool bars must NEVER write showRing=0");
  assert.ok(
    detachedBars.every((db) => db.stockViews.every((v) => v.__props.hidden === true)),
    "stock views of dropped pool bars must stay hidden"
  );

  // Also test 6-tick detachment drop does not write showRing=0
  const tempWin = h.makeViewObj("SBMainSwitcherWindow", { frame: [0, 0, 402, 874] });
  const tempBar = h.makeStatusBar({ battery: 92, dualSimView: true });
  tempBar.bar.__props.window = tempWin;
  h.triggerDataUpdate(tempBar.bar);
  h.fireAfterTimers();
  const cTemp = h.getContainer(tempBar.fg);
  assert.equal(cTemp.__props.hidden, false);
  tempBar.bar.__props.window = null;
  h.fireEveryTicks(7);
  assert.equal(cTemp.__props.hidden, false, "dropping detached bar after 6 ticks must NEVER write showRing=0");
  assert.ok(tempBar.stockViews.every((v) => v.__props.hidden === true), "stock views of dropped bar must stay hidden");
});

test("20. Discovers deeply nested SBHomeScreenWindow status bar via connectedScenes and clears isCCBar(E) latch when pooled bar moves from CC to Home", () => {
  const h = createJinsbHarness({ numericBool: true });

  // 1) Deeply nested SBHomeScreenWindow bar (depth 7) ONLY reachable via UIApplication.connectedScenes (not in views("STUIStatusBar"))
  const homeWin = h.makeViewObj("SBHomeScreenWindow", { frame: [0, 0, 402, 874] });
  let cur = homeWin;
  for (let d = 0; d < 6; d++) {
    const layer = h.makeViewObj("UIView", { frame: [0, 0, 402, 874] });
    cur.__methods["addSubview:"](layer);
    cur = layer;
  }
  const deepHomeBar = h.makeStatusBar({ battery: 90, dualSimView: true });
  deepHomeBar.bar.__props.window = homeWin;
  cur.__methods["addSubview:"](deepHomeBar.bar);
  h.state.sceneWindows.push(homeWin);

  // 2) Pooled STUIStatusBar that starts as CC expanded bar (E) (skipped) and is later reused on SBHomeScreenWindow
  const ccWin = h.makeViewObj("SBControlCenterWindow", { frame: [0, 0, 402, 874] });
  const pooledBar = h.makeStatusBar({ battery: 90, dualSimView: true });
  pooledBar.bar.__props.window = ccWin;
  pooledBar.bar.__methods.mode = () => 1;
  h.state.bars.push(pooledBar.bar);

  h.start();

  // Deeply nested Home bar discovered via connectedScenes must immediately render ring & hide stock glyphs!
  const cDeep = h.getContainer(deepHomeBar.fg);
  assert.ok(cDeep && cDeep.__props.hidden === false, "deep SBHomeScreenWindow bar must be discovered via connectedScenes and show ring");
  assert.ok(deepHomeBar.stockViews.every((v) => v.__props.hidden === true), "deep Home bar stock glyphs must be hidden");

  // While pooledBar is CC expanded bar (E), it must be skipped
  assert.ok(!h.getContainer(pooledBar.fg), "pooled CC expanded bar (E) must be skipped");
  assert.ok(pooledBar.stockViews.every((v) => v.__props.hidden === false));

  // Now SBStatusBarReusePool moves pooledBar into SBHomeScreenWindow -> CC(E) latch must clear and ring must mount!
  pooledBar.bar.__props.window = homeWin;
  pooledBar.bar.__methods.mode = () => 0;
  h.triggerMoveToWindow(pooledBar.bar);
  h.fireAfterTimers();
  const cPooled = h.getContainer(pooledBar.fg);
  assert.ok(cPooled && cPooled.__props.hidden === false, "pooled bar moved from CC(E) to SBHomeScreenWindow must clear latch and show ring");
  assert.ok(pooledBar.stockViews.every((v) => v.__props.hidden === true), "reused Home bar stock glyphs must be hidden");
});

test("21. Pixel-locked convertPoint:fromView:(nil) X anchor across Home & CC(C), frame-0 sync hide on new CC(C) bar, and cached green ring (zero gray-track flash)", () => {
  const h = createJinsbHarness({ numericBool: true });

  // Home bar with live 88% charging (green ring + bolt)
  const sbWin = h.makeViewObj("SBStatusBarWindow", { frame: [0, 0, 402, 874] });
  const homeBar = h.makeStatusBar({ battery: 88, charging: true, wifi: 3, cellularBars: 3, dualSimView: true });
  homeBar.bar.__props.window = sbWin;
  h.state.bars.push(homeBar.bar);
  h.start();

  const cHome = h.getContainer(homeBar.fg);
  const homeScreenCX = cHome.__props.frame[0] + cHome.__props.frame[2] / 2;

  // Brand-new CC(C) compact bar nested at x=83 inside SBControlCenterWindow, with UNPOPULATED battery=0 on frame 0!
  const ccWin = h.makeViewObj("SBControlCenterWindow", { frame: [0, 0, 402, 874] });
  const ccCompact = h.makeStatusBar({
    hasWindow: false,
    battery: 0,
    charging: false,
    wifiEnabled: false,
    wifi: -1,
    cellularEnabled: false,
    cellularBars: 0,
    dualSimView: true,
    includeStockGlyphs: false,
  });
  ccCompact.bar.__methods["setFrame:"]([0, 0, 303, 54]);
  ccCompact.fg.__methods["setFrame:"]([0, 0, 303, 54]);
  const cSim = h.makeViewObj("STUIStatusBarDualCellularSignalView", { frame: [219, 21, 20, 14] });
  const cWifi = h.makeViewObj("STUIStatusBarWifiSignalView", { frame: [241, 21, 16, 13] });
  const cBatt = h.makeViewObj("STUIStatusBarBatteryView", { frame: [261, 21, 27, 13] });
  ccCompact.fg.__methods["addSubview:"](cSim);
  ccCompact.fg.__methods["addSubview:"](cWifi);
  ccCompact.fg.__methods["addSubview:"](cBatt);
  const compactWrapper = h.makeViewObj(
    "STUIStatusBar_Wrapper",
    { frame: [83, 0, 303, 54], window: ccWin },
    { statusBar: () => ccCompact.bar, mode: () => 0 }
  );
  compactWrapper.__methods["addSubview:"](ccCompact.bar);
  ccWin.__methods["addSubview:"](compactWrapper);

  // Fire didMoveToWindow on brand-new live CC(C) bar -> defers asynchronously (0.015s) to never stall SpringBoard main thread!
  h.triggerMoveToWindow(ccCompact.bar);
  assert.equal(h.getContainer(ccCompact.fg), null, "didMoveToWindow must NOT synchronously mount/block main thread");
  h.fireAfterTimers();

  const cCC = h.getContainer(ccCompact.fg);
  assert.ok(cCC && cCC.__props.hidden === false, "new live CC(C) bar must mount and show ring on async flush");
  assert.equal(cSim.__props.hidden, true, "new CC(C) stock signal must be hidden");
  assert.equal(cWifi.__props.hidden, true, "new CC(C) stock wifi must be hidden");
  assert.equal(cBatt.__props.hidden, true, "new CC(C) stock battery must be hidden");

  // 1) X coordinate pixel-locked to Home bar via convertPoint:fromView:(nil)
  const ccScreenCX = 83 + cCC.__props.frame[0] + cCC.__props.frame[2] / 2;
  assert.equal(ccScreenCX, homeScreenCX, `CC(C) screen CX (${ccScreenCX}) must exactly match Home CX (${homeScreenCX})`);

  // 2) Cached green charging ring immediately painted (NEVER all-gray empty track despite unpopulated capacity=0!)
  const L = h.getLayers(cCC);
  assert.equal(L.progress.__props.hidden, false, "new CC(C) ring must immediately show colored progress arc, never gray empty track");
  assert.equal(h.rgbHex(L.progress.__props.strokeColor), "#34c759", "new CC(C) ring must inherit cached green charging color");
  assert.equal(L.bolt.__props.hidden, false, "new CC(C) ring must inherit cached charging bolt");
});

test("22. Silent _willDismiss pre-arms live Home bar before CC(C) exits (zero 1-frame flash, zero redraws/rebuilds) and snaps @3x fractional X to 0.0px diff", () => {
  const h = createJinsbHarness({ numericBool: true });

  const sbWin = h.makeViewObj("SBStatusBarWindow", { frame: [0, 0, 402, 874] });
  const homeBar = h.makeStatusBar({ battery: 90, charging: true, wifi: 3, cellularBars: 3, dualSimView: true });
  homeBar.bar.__props.window = sbWin;
  h.state.bars.push(homeBar.bar);
  h.start();

  const cHome = h.getContainer(homeBar.fg);
  const homeScreenCX = cHome.__props.frame[0] + cHome.__props.frame[2] / 2;

  // CC(C) compact bar nested at fractional @3x offset x = 83 + 1/3 pt (would cause 2px diff with Math.round!)
  const fracX = 83 + 1 / 3;
  const ccWin = h.makeViewObj("SBControlCenterWindow", { frame: [0, 0, 402, 874] });
  const ccCompact = h.makeStatusBar({ hasWindow: false, battery: 90, charging: true, dualSimView: true, includeStockGlyphs: false });
  ccCompact.bar.__methods["setFrame:"]([0, 0, 303, 54]);
  ccCompact.fg.__methods["setFrame:"]([0, 0, 303, 54]);
  const cBatt = h.makeViewObj("STUIStatusBarBatteryView", { frame: [261 - 1 / 3, 21, 27, 13] });
  ccCompact.fg.__methods["addSubview:"](cBatt);
  const compactWrapper = h.makeViewObj(
    "STUIStatusBar_Wrapper",
    { frame: [fracX, 0, 303, 54], window: ccWin },
    { statusBar: () => ccCompact.bar, mode: () => 0 }
  );
  compactWrapper.__methods["addSubview:"](ccCompact.bar);
  ccWin.__methods["addSubview:"](compactWrapper);
  h.triggerMoveToWindow(ccCompact.bar);
  h.fireAfterTimers();

  const cCC = h.getContainer(ccCompact.fg);
  const ccScreenCX = fracX + cCC.__props.frame[0] + cCC.__props.frame[2] / 2;
  assert.ok(
    Math.abs(ccScreenCX - homeScreenCX) < 0.01,
    `CC(C) screen CX (${ccScreenCX}) must match Home CX (${homeScreenCX}) within 0.01pt (0px @3x)`
  );

  // Simulate iOS resetting Home bar's native Wi-Fi & Battery to hidden=false while CC was open
  for (const sv of homeBar.stockViews) sv.__methods["setHidden:"](false);
  cHome.__methods["setHidden:"](true);

  const pathsBefore = h.stats.setPathCalls;
  h.triggerSBCCWillDismiss();

  // Synchronously pre-armed BEFORE CC(C) exits, without rebuilding container or redrawing paths!
  assert.equal(h.getContainer(homeBar.fg), cHome, "must NOT rebuild existing Home ringView container");
  assert.equal(cHome.__props.hidden, false, "_willDismiss must synchronously ensure Home ringView is visible");
  assert.ok(homeBar.stockViews.every((v) => v.__props.hidden === true), "_willDismiss must synchronously re-hide all Home stock glyphs");
  assert.equal(h.stats.setPathCalls, pathsBefore, "silent _willDismiss pre-arm must perform zero synchronous redraws");
});

test("23. Multi-device Dynamic Island auto-alignment (Right Center / Next to Island / Lock X / Live Island), clock-aligned Y, and Dark Pill backdrop", () => {
  const h = createJinsbHarness({ numericBool: true });
  const black = h.makeColorObj(0, 0, 0, 1);

  const sbWin = h.makeViewObj(
    "SBStatusBarWindow",
    { frame: [0, 0, 402, 874] },
    { safeAreaInsets: () => [62, 0, 34, 0] }
  );
  const homeBar = h.makeStatusBar({ battery: 84, charging: false, wifi: 3, cellularBars: 4, fgColor: black, dualSimView: true });
  homeBar.bar.__props.window = sbWin;
  h.state.bars.push(homeBar.bar);

  // Expanded live Dynamic Island (e.g. music/recording pill: x=100..302 => live right = 302)
  const aperture = h.makeViewObj("SBSystemApertureContainerView", { frame: [100, 11, 202, 37], window: sbWin });
  sbWin.__methods["addSubview:"](aperture);
  h.state.apertureViews.push(aperture);

  h.start();

  const cHome = h.getContainer(homeBar.fg);
  const L = h.getLayers(cHome);

  // 1) Default: Right Center + Lock Horizontal X = true -> ignores expanded aperture (302) and uses static 126pt island (right=264 -> cx=333.0)
  const cx1 = cHome.__props.frame[0] + cHome.__props.frame[2] / 2;
  assert.ok(Math.abs(cx1 - 333.0) < 0.1, `Right Center locked CX must be 333.0, got ${cx1}`);
  // Vertical Y: prioritize current bar's own battery vertical center (falls back to clock center.y when no battery view)
  const battView = homeBar.stockViews.find((v) => v.__class.includes("BatteryView"));
  const battCY = battView.__props.frame[1] + battView.__props.frame[3] / 2;
  const cy1 = cHome.__props.frame[1] + cHome.__props.frame[3] / 2;
  assert.ok(Math.abs(cy1 - battCY) < 0.25, `vertical Y must align to bar battery center.y (${battCY}), got ${cy1}`);
  // Default backdrop is transparent ("none")
  assert.equal(L.backdrop.__props.hidden, true, "default Ring Backdrop must be hidden (transparent)");
  // Never re-introduces scale(0.0001) transform on hidden native glyphs
  assert.deepEqual([...homeBar.stockViews[0].__props.transform], [1, 0, 0, 1, 0, 0], "must NOT use scale(0.0001) transform");

  // 2) Next to Dynamic Island (gap = 10pt, sz = 26 => 264 + 10 + 13 = 287.0)
  h.setPrefs({ alignMode: "紧跟灵动岛 / Next to Dynamic Island", islandGap: 10 });
  const cx2 = cHome.__props.frame[0] + cHome.__props.frame[2] / 2;
  assert.ok(Math.abs(cx2 - 287.0) < 0.1, `Next to Island (gap=10) CX must be 287.0, got ${cx2}`);

  // 3) Unlock Horizontal X (lockHorizontalX = false) -> follows live aperture right edge (302 + 10 + 13 = 325.0)
  h.setPrefs({ lockHorizontalX: false });
  const cx3 = cHome.__props.frame[0] + cHome.__props.frame[2] / 2;
  assert.ok(Math.abs(cx3 - 325.0) < 0.1, `Unlocked Next to Island must follow live aperture right (325.0), got ${cx3}`);

  // 4) offsetY adds to battCY
  h.setPrefs({ offsetY: 3 });
  const cy4 = cHome.__props.frame[1] + cHome.__props.frame[3] / 2;
  assert.ok(Math.abs(cy4 - (battCY + 3)) < 0.25, `offsetY=+3 must shift center.y to ${battCY + 3}, got ${cy4}`);

  // 5) Dark Pill backdrop enables L.backdrop and switches adaptive light-wallpaper foreground to crisp white
  h.setPrefs({ ringBackdrop: "深色胶囊底 / Dark Pill" });
  assert.equal(L.backdrop.__props.hidden, false, "Dark Pill backdrop layer must be visible");
  assert.equal(h.rgbHex(L.dotActive.__props.fillColor), "#ffffff", "Dark Pill adaptive foreground must switch to white");

  // 6) Non-regression guards: no scale(0.0001) and no private allWindowsIncludingInternalWindows API
  assert.ok(!TWEAK_SRC.includes("allWindowsIncludingInternalWindows"), "must NOT use private allWindowsIncludingInternalWindows API");
  assert.ok(!TWEAK_SRC.includes("0.0001"), "must NOT re-introduce scale(0.0001)");
});

test("24. Zero horizontal shift across Home, CC(C), and Notification Center pull-down (prearm_pool -> win!=nil sync), plus CC(C) dismiss color inheritance in light Apps", () => {
  const h = createJinsbHarness({ numericBool: true });
  const white = h.makeColorObj(1, 1, 1, 1);
  const black = h.makeColorObj(0, 0, 0, 1);

  // 1) Light-background App main status bar (black textColor)
  const sbWin = h.makeViewObj(
    "SBStatusBarWindow",
    { frame: [0, 0, 402, 874] },
    { safeAreaInsets: () => [62, 0, 34, 0] }
  );
  const appBar = h.makeStatusBar({ battery: 82, charging: false, wifi: 3, cellularBars: 4, fgColor: black, dualSimView: true });
  appBar.bar.__props.window = sbWin;
  appBar.barProps.styleTextColor = black;

  // 2) Pre-armed CC(C) bar created while win == nil (prearm_pool), then later attached inside an inset wrapper (+17.33pt)
  const ccWin = h.makeViewObj("SBControlCenterWindow", { frame: [0, 0, 402, 874] }, { safeAreaInsets: () => [62, 0, 34, 0] });
  const ccCompact = h.makeStatusBar({ hasWindow: false, battery: 82, charging: false, wifi: 3, cellularBars: 4, fgColor: white, dualSimView: true });
  ccCompact.bar.__methods["setFrame:"]([0, 0, 384.67, 54]);
  ccCompact.fg.__methods["setFrame:"]([0, 0, 384.67, 54]);
  const ccBattView = ccCompact.stockViews.find((v) => v.__class.includes("BatteryView"));
  ccBattView.__methods["setFrame:"]([344 - 17.33, 21, 27, 13]);

  // 3) Pre-armed Notification Center bar created while win == nil, then attached inside an inset wrapper (+32.67pt)
  const ncWin = h.makeViewObj("SBCoverSheetWindow", { frame: [0, 0, 402, 874] }, { safeAreaInsets: () => [62, 0, 34, 0] });
  const ncBar = h.makeStatusBar({ hasWindow: false, battery: 82, charging: false, wifi: 3, cellularBars: 4, fgColor: white, dualSimView: true });
  ncBar.bar.__methods["setFrame:"]([0, 0, 369.33, 54]);
  ncBar.fg.__methods["setFrame:"]([0, 0, 369.33, 54]);

  h.state.bars.push(appBar.bar, ccCompact.bar, ncBar.bar);
  h.start();

  const cApp = h.getContainer(appBar.fg);
  const cCC = h.getContainer(ccCompact.fg);
  const cNC = h.getContainer(ncBar.fg);
  assert.ok(cApp && cCC && cNC);

  // Attach pre-armed CC(C) bar into SBControlCenterWindow with +17.33pt wrapper offset, then fire fg_color(white)
  const ccWrap = h.makeViewObj("STUIStatusBar_Wrapper", { frame: [17.33, 0, 384.67, 54], window: ccWin }, { statusBar: () => ccCompact.bar, mode: () => 0 });
  ccWrap.__methods["addSubview:"](ccCompact.bar);
  ccWin.__methods["addSubview:"](ccWrap);
  h.triggerFgColor(ccCompact.bar, white);

  // Attach pre-armed NC bar into SBCoverSheetWindow with +32.67pt wrapper offset, then fire style_attr(white)
  const ncWrap = h.makeViewObj("UIView", { frame: [32.67, 0, 369.33, 54], window: ncWin });
  ncWrap.__methods["addSubview:"](ncBar.bar);
  ncWin.__methods["addSubview:"](ncWrap);
  h.triggerStyleUpdate(ncBar.bar, white);
  h.fireAfterTimers();

  // Verify coordinate correction after async flush: all 3 bars match screen-absolute X within < 0.5pt!
  const appScreenCX = cApp.__props.frame[0] + cApp.__props.frame[2] / 2;
  const ccScreenCX = 17.33 + cCC.__props.frame[0] + cCC.__props.frame[2] / 2;
  const ncScreenCX = 32.67 + cNC.__props.frame[0] + cNC.__props.frame[2] / 2;
  assert.ok(Math.abs(ccScreenCX - appScreenCX) < 0.5, `CC(C) screenX (${ccScreenCX}) must match App screenX (${appScreenCX}) within <0.5pt`);
  assert.ok(Math.abs(ncScreenCX - appScreenCX) < 0.5, `NC screenX (${ncScreenCX}) must match App screenX (${appScreenCX}) within <0.5pt`);

  // Verify diagnostic pos logs were emitted for all 3 windows with bar.bounds.width | superview.frame.x | targetScreenX | localX
  const posLogs = h.logs.filter((l) => l.includes("pos | bar="));
  assert.ok(posLogs.some((l) => l.includes("SBStatusBarWindow") && l.includes("bar.bounds.width=") && l.includes("superview.frame.x=") && l.includes("targetScreenX=") && l.includes("localX=")), "must log pos line for SBStatusBarWindow");
  assert.ok(posLogs.some((l) => l.includes("SBControlCenterWindow")), "must log pos line for SBControlCenterWindow");
  assert.ok(posLogs.some((l) => l.includes("SBCoverSheetWindow")), "must log pos line for SBCoverSheetWindow");

  // CC(C) follows lastKnownNonCCDark (black) instead of SBControlCenterWindow's hardcoded white!
  assert.equal(h.rgbHex(h.getLayers(cApp).dotActive.__props.fillColor), "#000000", "App bar must remain black");
  assert.equal(h.rgbHex(h.getLayers(cCC).dotActive.__props.fillColor), "#000000", "CC(C) must use lastKnownNonCCDark (black), never hardcoded white");

  // Dismiss Control Center -> CC(C) stays black synchronously on _willDismiss!
  h.triggerSBCCWillDismiss();
  assert.equal(h.rgbHex(h.getLayers(cCC).dotActive.__props.fillColor), "#000000", "CC(C) must stay black on _willDismiss");
  assert.equal(h.getLabels(cCC).pct.__props.textColor.__props.r, 0, "CC(C) percentage text must be black on _willDismiss");
});

test("25. CC(C) ring hides when CC(E) is expanded (no power-button overlap), stays Y-locked during pull-down, and reappears on _willDismiss", () => {
  const h = createJinsbHarness({ numericBool: true });
  const white = h.makeColorObj(1, 1, 1, 1);
  const black = h.makeColorObj(0, 0, 0, 1);

  const sbWin = h.makeViewObj("SBStatusBarWindow", { frame: [0, 0, 402, 874] }, { safeAreaInsets: () => [62, 0, 34, 0] });
  const appBar = h.makeStatusBar({ battery: 88, charging: false, wifi: 3, cellularBars: 4, fgColor: black, dualSimView: true });
  appBar.bar.__props.window = sbWin;
  appBar.barProps.styleTextColor = black;
  h.state.bars.push(appBar.bar);
  h.start();

  const clockCY = appBar.clock.__props.frame[1] + appBar.clock.__props.frame[3] / 2;

  // Build CC(C) compact bar inside a wrapper shifted DOWN by +24pt during pull-down transition
  const ccWin = h.makeViewObj("SBControlCenterWindow", { frame: [0, 0, 402, 874] }, { safeAreaInsets: () => [62, 0, 34, 0] });
  const ccCompact = h.makeStatusBar({ hasWindow: false, battery: 88, charging: false, wifi: 3, cellularBars: 4, fgColor: white, dualSimView: true, includeStockGlyphs: false });
  ccCompact.bar.__methods["setFrame:"]([0, 0, 303, 54]);
  ccCompact.fg.__methods["setFrame:"]([0, 0, 303, 54]);
  const cBatt = h.makeViewObj("STUIStatusBarBatteryView", { frame: [261, 21, 27, 13] });
  ccCompact.fg.__methods["addSubview:"](cBatt);
  const ccWrap = h.makeViewObj("STUIStatusBar_Wrapper", { frame: [83, 24, 303, 54], window: ccWin }, { statusBar: () => ccCompact.bar, mode: () => 0 });
  ccWrap.__methods["addSubview:"](ccCompact.bar);
  ccWin.__methods["addSubview:"](ccWrap);

  // Pull-down start: CC(C) attaches -> ring mounts on async flush and stays locked to CC(C)'s own cBatt center.y
  h.triggerMoveToWindow(ccCompact.bar);
  h.fireAfterTimers();
  const cCC = h.getContainer(ccCompact.fg);
  assert.ok(cCC && cCC.__props.hidden === false, "CC(C) ring must be visible during initial pull-down");
  const ccLocalCY = cCC.__props.frame[1] + cCC.__props.frame[3] / 2;
  const cBattCY = cBatt.__props.frame[1] + cBatt.__props.frame[3] / 2;
  assert.ok(Math.abs(ccLocalCY - cBattCY) < 0.25, `CC(C) local center.y (${ccLocalCY}) must align to its own battRect center.y (${cBattCY}), never float up`);

  // CC expands: CC(E) expanded bar attaches to SBControlCenterWindow (even with alpha=0 preparing to fade in!) -> CC(C) ring hides!
  const ccExpanded = h.makeStatusBar({ hasWindow: false, battery: 88, charging: false, fgColor: white, dualSimView: true, includeStockGlyphs: false });
  ccExpanded.bar.__props.alpha = 0;
  const expWrap = h.makeViewObj("STUIStatusBar_Wrapper", { frame: [24, 0, 354, 54], window: ccWin }, { statusBar: () => ccExpanded.bar, mode: () => 1 });
  expWrap.__methods["addSubview:"](ccExpanded.bar);
  ccWin.__methods["addSubview:"](expWrap);
  h.triggerMoveToWindow(ccExpanded.bar);
  h.fireAfterTimers();

  assert.equal(cCC.__props.hidden, true, "CC(C) ring MUST hide when CC(E) attaches (even at alpha=0) so it never overlaps the power button");
  assert.equal(cBatt.__props.hidden, true, "CC(C) native battery must stay hidden while CC is expanded");

  // User starts dismissing CC -> CC(C) ring immediately reappears with inherited black foreground color!
  h.triggerSBCCWillDismiss();
  assert.equal(cCC.__props.hidden, false, "CC(C) ring must reappear on _willDismiss for smooth exit");
  assert.equal(h.rgbHex(h.getLayers(cCC).dotActive.__props.fillColor), "#000000", "CC(C) must inherit underlying App black tint on _willDismiss");
});

test("26. v1.7.4: CC(C) anchors to own battRect+delta (immune to wrapper animation drift), uses lastKnownNonCCDark, and ccDismissing survives timer_discover while CC(E) fades out", () => {
  const h = createJinsbHarness({ numericBool: true });
  const white = h.makeColorObj(1, 1, 1, 1);
  const black = h.makeColorObj(0, 0, 0, 1);

  const sbWin = h.makeViewObj("SBStatusBarWindow", { frame: [0, 0, 402, 874] }, { safeAreaInsets: () => [62, 0, 34, 0] });
  const appBar = h.makeStatusBar({ battery: 76, charging: false, wifi: 3, cellularBars: 4, fgColor: black, dualSimView: true });
  appBar.bar.__props.window = sbWin;
  appBar.barProps.styleTextColor = black;
  h.state.bars.push(appBar.bar);
  h.start();

  // App bar battery is at [344, 21, 27, 13] (center.x = 357.5), ring cx = 333.0 => delta = -24.5
  const cApp = h.getContainer(appBar.fg);
  const appLocalCX = cApp.__props.frame[0] + cApp.__props.frame[2] / 2;

  // Build CC(C) whose animated wrapper has drifted to frame.x = 120 (bogus animation offset),
  // while its own native battery sits at local x = 224 (224 + 13.5 = 237.5).
  const ccWin = h.makeViewObj("SBControlCenterWindow", { frame: [0, 0, 402, 874] }, { safeAreaInsets: () => [62, 0, 34, 0] });
  const ccCompact = h.makeStatusBar({ hasWindow: false, battery: 76, charging: false, wifi: 3, cellularBars: 4, fgColor: white, dualSimView: true, includeStockGlyphs: false });
  ccCompact.bar.__methods["setFrame:"]([0, 0, 303, 54]);
  ccCompact.fg.__methods["setFrame:"]([0, 0, 303, 54]);
  const cBatt = h.makeViewObj("STUIStatusBarBatteryView", { frame: [224, 21, 27, 13] });
  ccCompact.fg.__methods["addSubview:"](cBatt);
  const ccWrap = h.makeViewObj("STUIStatusBar_Wrapper", { frame: [120, 0, 303, 54], window: ccWin }, { statusBar: () => ccCompact.bar, mode: () => 0 });
  ccWrap.__methods["addSubview:"](ccCompact.bar);
  ccWin.__methods["addSubview:"](ccWrap);
  h.triggerMoveToWindow(ccCompact.bar);
  h.fireAfterTimers();

  const cCC = h.getContainer(ccCompact.fg);
  const ccLocalCX = cCC.__props.frame[0] + cCC.__props.frame[2] / 2;
  const expectedDelta = appLocalCX - (344 + 27 / 2);
  const expectedCCLocalCX = 224 + 27 / 2 + expectedDelta;
  assert.ok(Math.abs(ccLocalCX - expectedCCLocalCX) < 0.25, `CC(C) localX (${ccLocalCX}) must equal battCX + delta (${expectedCCLocalCX}), ignoring wrapper drift`);

  // CC(C) immediately uses lastKnownNonCCDark (black) rather than SBControlCenterWindow's white
  assert.equal(h.rgbHex(h.getLayers(cCC).dotActive.__props.fillColor), "#000000", "CC(C) must render black from lastKnownNonCCDark");

  // CC expands -> CC(E) attaches -> CC(C) hides
  const ccExpanded = h.makeStatusBar({ hasWindow: false, battery: 76, charging: false, fgColor: white, dualSimView: true, includeStockGlyphs: false });
  const expWrap = h.makeViewObj("STUIStatusBar_Wrapper", { frame: [24, 0, 354, 54], window: ccWin }, { statusBar: () => ccExpanded.bar, mode: () => 1 });
  expWrap.__methods["addSubview:"](ccExpanded.bar);
  ccWin.__methods["addSubview:"](expWrap);
  h.triggerMoveToWindow(ccExpanded.bar);
  h.fireAfterTimers();
  assert.equal(cCC.__props.hidden, true, "CC(C) hides when CC(E) attaches");

  // Dismiss starts -> CC(C) reappears; even if timer_discover fires while CC(E) is still fading out in ccWin, CC(C) MUST NOT be hidden!
  h.triggerSBCCWillDismiss();
  assert.equal(cCC.__props.hidden, false, "CC(C) reappears on _willDismiss");
  h.fireEveryTicks(3); // triggers timer_discover while ccExpanded still has window = ccWin
  assert.equal(cCC.__props.hidden, false, "timer_discover must NOT prematurely hide CC(C) while CC(E) is still fading out during dismissal");

  // Only when CC(E) detaches (win == nil) does ccDismissing clear; a subsequent new CC(E) attach suppresses CC(C) again!
  ccExpanded.bar.__methods["removeFromSuperview"]();
  ccExpanded.bar.__props.window = null;
  h.triggerMoveToWindow(ccExpanded.bar);
  h.fireAfterTimers();

  // Re-open CC with a new CC(E) bar -> ccDismissing cleared and CC(C) hides cleanly again
  const ccExpanded2 = h.makeStatusBar({ hasWindow: false, battery: 76, charging: false, fgColor: white, dualSimView: true, includeStockGlyphs: false });
  const expWrap2 = h.makeViewObj("STUIStatusBar_Wrapper", { frame: [24, 0, 354, 54], window: ccWin }, { statusBar: () => ccExpanded2.bar, mode: () => 1 });
  expWrap2.__methods["addSubview:"](ccExpanded2.bar);
  ccWin.__methods["addSubview:"](expWrap2);
  h.triggerMoveToWindow(ccExpanded2.bar);
  h.fireAfterTimers();
  assert.equal(cCC.__props.hidden, true, "new CC(E) attach on next CC open must suppress CC(C) again");
});

test("27. v1.7.5: live battView center X refresh on CC(C) width shrink (600->355) and hidden-window guard for lastKnownNonCCDark", () => {
  const h = createJinsbHarness({ numericBool: true });
  const white = h.makeColorObj(1, 1, 1, 1);
  const black = h.makeColorObj(0, 0, 0, 1);

  // 1) Visible light-App bar (black) establishes lastKnownNonCCDark = true and lastKnownBattAnchorDeltaX
  const sbWin = h.makeViewObj("SBStatusBarWindow", { frame: [0, 0, 402, 874] }, { safeAreaInsets: () => [62, 0, 34, 0] });
  const appBar = h.makeStatusBar({ battery: 80, charging: false, wifi: 3, cellularBars: 4, fgColor: black, dualSimView: true });
  appBar.bar.__props.window = sbWin;
  appBar.barProps.styleTextColor = black;

  // 2) Hidden white HomeScreenWindow bar (hidden=true) must NEVER pollute lastKnownNonCCDark!
  const hiddenHomeWin = h.makeViewObj("SBHomeScreenWindow", { frame: [0, 0, 402, 874], hidden: true });
  const hiddenHomeBar = h.makeStatusBar({ battery: 80, charging: false, wifi: 3, cellularBars: 4, fgColor: white, dualSimView: true });
  hiddenHomeBar.bar.__props.window = hiddenHomeWin;
  hiddenHomeBar.barProps.styleTextColor = white;

  h.state.bars.push(appBar.bar, hiddenHomeBar.bar);
  h.start();

  const cApp = h.getContainer(appBar.fg);
  const appLocalCX = cApp.__props.frame[0] + cApp.__props.frame[2] / 2;
  const expectedDelta = appLocalCX - (344 + 27 / 2);

  // Trigger fg_color(white) on the hidden Home bar -> must NOT flip lastKnownNonCCDark to false
  h.triggerFgColor(hiddenHomeBar.bar, white);
  h.fireAfterTimers();

  // 3) CC(C) initially mounted at wide width=600 with cBatt at x=520
  const ccWin = h.makeViewObj("SBControlCenterWindow", { frame: [0, 0, 402, 874] }, { safeAreaInsets: () => [62, 0, 34, 0] });
  const ccCompact = h.makeStatusBar({ hasWindow: false, battery: 80, charging: false, wifi: 3, cellularBars: 4, fgColor: white, dualSimView: true, includeStockGlyphs: false });
  ccCompact.bar.__methods["setFrame:"]([0, 0, 600, 54]);
  ccCompact.fg.__methods["setFrame:"]([0, 0, 600, 54]);
  const cBatt = h.makeViewObj("STUIStatusBarBatteryView", { frame: [520, 21, 27, 13] });
  ccCompact.fg.__methods["addSubview:"](cBatt);
  const ccWrap = h.makeViewObj("STUIStatusBar_Wrapper", { frame: [-198, 0, 600, 54], window: ccWin }, { statusBar: () => ccCompact.bar, mode: () => 0 });
  ccWrap.__methods["addSubview:"](ccCompact.bar);
  ccWin.__methods["addSubview:"](ccWrap);
  h.triggerMoveToWindow(ccCompact.bar);
  h.fireAfterTimers();

  const cCC = h.getContainer(ccCompact.fg);
  assert.equal(h.rgbHex(h.getLayers(cCC).dotActive.__props.fillColor), "#000000", "hidden white Home window must NOT pollute lastKnownNonCCDark");

  // Simulate iOS shrinking CC(C) from width=600 to width=355 (cBatt moves from x=520 to x=275) without full rescan
  ccCompact.bar.__methods["setFrame:"]([0, 0, 355, 54]);
  ccCompact.fg.__methods["setFrame:"]([0, 0, 355, 54]);
  cBatt.__methods["setFrame:"]([275, 21, 27, 13]);

  // Also hide appBar's window temporarily so ALL non-CC windows are hidden during _willDismiss -> must fall back to cached lastKnownNonCCDark=true!
  sbWin.__props.hidden = true;
  h.triggerSBCCWillDismiss();

  const ccLocalCXAfterShrink = cCC.__props.frame[0] + cCC.__props.frame[2] / 2;
  const expectedAfterShrink = 275 + 27 / 2 + expectedDelta;
  assert.ok(
    Math.abs(ccLocalCXAfterShrink - expectedAfterShrink) < 0.25,
    `repositionContainerInWindow must live-refresh rec.battView X (${ccLocalCXAfterShrink} vs ${expectedAfterShrink}) after 600->355 shrink`
  );
  assert.equal(
    h.rgbHex(h.getLayers(cCC).dotActive.__props.fillColor),
    "#000000",
    "when all non-CC windows are hidden on _willDismiss, must fall back to cached lastKnownNonCCDark (black)"
  );
});

test("28. v1.7.7: SBMainSwitcherWindow app open/close transition bars never block frame 0 synchronously (preserves native iOS app animations)", () => {
  const h = createJinsbHarness({ numericBool: true });
  const black = h.makeColorObj(0, 0, 0, 1);

  const sbWin = h.makeViewObj("SBStatusBarWindow", { frame: [0, 0, 402, 874] });
  const homeBar = h.makeStatusBar({ battery: 85, wifi: 3, cellularBars: 4, dualSimView: true });
  homeBar.bar.__props.window = sbWin;
  h.state.bars.push(homeBar.bar);
  h.start();

  // Simulate opening/closing an App: SpringBoard spawns a brand-new STUIStatusBar inside SBMainSwitcherWindow
  const swWin = h.makeViewObj("SBMainSwitcherWindow", { frame: [0, 0, 402, 874] });
  const swBar = h.makeStatusBar({ hasWindow: false, battery: 85, wifi: 3, cellularBars: 4, dualSimView: true });
  swBar.bar.__props.window = swWin;

  const pathsBefore = h.stats.setPathCalls;
  h.triggerMoveToWindow(swBar.bar);
  h.triggerFgColor(swBar.bar, black);
  h.triggerStyleUpdate(swBar.bar, black);

  // Zero synchronous drawing or container creation while App open/close animation is starting!
  assert.equal(h.stats.setPathCalls, pathsBefore, "SBMainSwitcherWindow hooks must do ZERO synchronous drawing");
  assert.equal(h.getContainer(swBar.fg), null, "SBMainSwitcherWindow bar must defer widget creation asynchronously via after()");

  // Once after() flushes asynchronously, DuoCluster mounts cleanly on the switcher bar
  h.fireAfterTimers();
  const cSw = h.getContainer(swBar.fg);
  assert.ok(cSw && cSw.__props.hidden === false, "deferred after() flush must mount DuoCluster on SBMainSwitcherWindow bar");
});

test("29. v1.7.8: FBSceneManager cross-process foreground App dark/light detection in _willDismiss + zero sync syncBar/reposition in STUIStatusBar hooks", () => {
  const h = createJinsbHarness({ numericBool: true });
  const white = h.makeColorObj(1, 1, 1, 1);

  // SpringBoard's own bar is white (e.g. dark wallpaper), so lastKnownNonCCDark starts as false!
  const sbWin = h.makeViewObj("SBStatusBarWindow", { frame: [0, 0, 402, 874] });
  const sbBar = h.makeStatusBar({ battery: 70, wifi: 3, cellularBars: 4, fgColor: white, dualSimView: true });
  sbBar.bar.__props.window = sbWin;
  h.state.bars.push(sbBar.bar);
  h.start();

  // Mount CC(C) compact bar
  const ccWin = h.makeViewObj("SBControlCenterWindow", { frame: [0, 0, 402, 874] });
  const ccCompact = h.makeStatusBar({ hasWindow: false, battery: 70, wifi: 3, cellularBars: 4, fgColor: white, dualSimView: true });
  const ccWrap = h.makeViewObj("STUIStatusBar_Wrapper", { frame: [0, 0, 402, 54], window: ccWin }, { statusBar: () => ccCompact.bar, mode: () => 0 });
  ccWrap.__methods["addSubview:"](ccCompact.bar);
  ccWin.__methods["addSubview:"](ccWrap);
  h.triggerMoveToWindow(ccCompact.bar);
  h.fireAfterTimers();
  const cCC = h.getContainer(ccCompact.fg);
  assert.equal(h.rgbHex(h.getLayers(cCC).dotActive.__props.fillColor), "#ffffff");

  // 1) Foreground external light App (statusBarStyle === 3: DarkContent) -> _willDismiss overrides to black immediately!
  h.state.fbScenes = [
    h.makeFBScene({ identifier: "com.apple.SpringBoard", isForeground: true, statusBarStyle: 1 }),
    h.makeFBScene({ identifier: "sceneID:com.tencent.xin-default", isForeground: true, statusBarStyle: 3 }),
  ];
  h.triggerSBCCWillDismiss();
  assert.equal(h.rgbHex(h.getLayers(cCC).dotActive.__props.fillColor), "#000000", "statusBarStyle=3 must immediately render CC(C) black on _willDismiss");
  assert.ok(h.logs.some((l) => l.includes("cc_dismiss_dark | appDark=true | finalDark=true")), "must log cc_dismiss_dark with appDark=true");

  // 2) Foreground external dark App (statusBarStyle === 0 default + userInterfaceStyle === 2 Dark) -> _willDismiss overrides to white!
  h.state.fbScenes = [
    h.makeFBScene({ identifier: "sceneID:com.apple.Preferences-default", isForeground: true, statusBarStyle: 0, userInterfaceStyle: 2 }),
  ];
  h.triggerSBCCWillDismiss();
  assert.equal(h.rgbHex(h.getLayers(cCC).dotActive.__props.fillColor), "#ffffff", "statusBarStyle=0 + userInterfaceStyle=2 must render CC(C) white");
  assert.ok(h.logs.some((l) => l.includes("cc_dismiss_dark | appDark=false | finalDark=false")), "must log cc_dismiss_dark with appDark=false");

  // 3) Foreground external light App (statusBarStyle === 0 default + userInterfaceStyle === 1 Light) -> _willDismiss overrides to black!
  h.state.fbScenes = [
    h.makeFBScene({ identifier: "sceneID:com.apple.mobilesafari-default", isForeground: true, statusBarStyle: 0, userInterfaceStyle: 1 }),
  ];
  h.triggerSBCCWillDismiss();
  assert.equal(h.rgbHex(h.getLayers(cCC).dotActive.__props.fillColor), "#000000", "statusBarStyle=0 + userInterfaceStyle=1 must render CC(C) black");

  // 4) No external foreground App (e.g. Home Screen / SpringBoard only) -> returns null, preserves lastKnownNonCCDark
  h.state.fbScenes = [
    h.makeFBScene({ identifier: "com.apple.SpringBoard", isForeground: true, statusBarStyle: 1 }),
    h.makeFBScene({ identifier: "com.apple.ControlCenter", isForeground: true, statusBarStyle: 1 }),
  ];
  sbWin.__props.hidden = true;
  h.triggerSBCCWillDismiss();
  assert.ok(h.logs.some((l) => l.includes("cc_dismiss_dark | appDark=null | finalDark=true")), "no external app must return null and keep cached lastKnownNonCCDark");
});

test("30. v1.7.9: zero global CATransaction calls and per-layer NSNull actions set on all CAShapeLayers", () => {
  const h = createJinsbHarness({ numericBool: true });
  const black = h.makeColorObj(0, 0, 0, 1);
  const white = h.makeColorObj(1, 1, 1, 1);

  const sbWin = h.makeViewObj("SBStatusBarWindow", { frame: [0, 0, 402, 874] });
  const sbBar = h.makeStatusBar({ battery: 82, wifi: 3, cellularBars: 4, fgColor: white, dualSimView: true });
  sbBar.bar.__props.window = sbWin;
  h.state.bars.push(sbBar.bar);
  h.start();

  // Exercise data update, foreground color switch, and CC _willDismiss
  sbBar.dataState.battery = 54;
  h.triggerDataUpdate(sbBar.bar);
  h.fireAfterTimers();
  h.triggerFgColor(sbBar.bar, black);
  h.fireAfterTimers();
  h.triggerSBCCWillDismiss();

  assert.equal(h.errors.length, 0);
  assert.equal(h.stats.invalidSelectorCalls.length, 0);
  assert.equal(h.txBalance.begins, 0, "must NEVER call CATransaction.begin");
  assert.equal(h.txBalance.commits, 0, "must NEVER call CATransaction.commit");
  assert.ok(!TWEAK_SRC.includes("CATransaction"), "tweak.js must not reference global CATransaction");

  const c = h.getContainer(sbBar.fg);
  const L = h.getLayers(c);
  const expectedKeys = ["path", "fillColor", "strokeColor", "lineWidth", "hidden", "position", "bounds"];
  for (const [layerName, layer] of Object.entries(L)) {
    const actions = layer.__props.actions;
    assert.ok(actions && actions.__class === "NSMutableDictionary", `${layerName} must have NSMutableDictionary actions`);
    for (const k of expectedKeys) {
      const val = actions.__props.map[k];
      assert.ok(val && val.__class === "NSNull", `${layerName}.actions[${k}] must be NSNull`);
    }
  }
});














