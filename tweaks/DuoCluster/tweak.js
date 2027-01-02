// DuoCluster 1.7.0 — jinsb 2.x SpringBoard script tweak.
// Ports the iPhone Duo 3-in-1 status cluster (battery ring + percentage/bolt,
// center Wi-Fi / 5G·LTE / airplane indicator, bottom 4 cellular dots) to bar iPhones.
// Built strictly for jinsb's Script.m Objective-C bridge:
//   - Zero high-frequency UIKit hooks (no layoutSubviews / applyStyleAttributes:)
//   - Universal multi-device Dynamic Island / Notch auto-alignment (Right Center / Next to Island / Lock X)
//   - Optional Dark Pill backdrop (default transparent native Duo style)
//   - Zero CC global-toggle IPC storm: non-CC bars AND CC compact bar (C) stay showRing=1 with
//     pixel-snapped (1/scale) convertPoint:fromView:(nil) X anchor; ONLY CC expanded bar (E) is skipped
//   - Silent _willDismiss pre-arm on live non-CC cached refs (eliminates 1-frame CC->Home handoff flash)
//   - Frame-0 synchronous first-mount for new live bars & cached battery state guard (zero gray-ring flash)
//   - Multi-scene window discovery (connectedScenes + app.windows) & CC->Home reuse reset
//   - Caps detached win=nil pool records by dropping references only (never writing showRing=0)
//   - Single exclusive applyVisibility(rec, showRing, reason) enforcing ringHidden !== nativeHidden
//   - No direct Proxy identity comparison / Map keys (uses isEqual: + DUO_TAG)
//   - CGPath / CGColor passed opaquely as JSPtr (safe on A19 Pro MTE, jinsb 1.0.11+)
//   - respondsToSelector: checked & cached before optional getters (fixes Issue #65)
//   - CIColor luminance calculation instead of UIColor getRed:green:blue:alpha:
//   - Diff-keyed redraws & per-layer disabled implicit actions (low CPU, Issue #99)
//   - Full whenGone() & onSwitch(false) restoration

(() => {
  "use strict";

  const VERSION = "1.7.9";
  const LOG_PREFIX = "DuoCluster " + VERSION + ": ";
  const DUO_TAG = 0x44554f31; // "DUO1"
  const DESIGN_SIZE = 436.0;
  const DESIGN_CX = 237.0;
  const DESIGN_CY = 211.0;
  const RING_RADIUS = 163.0;
  const RING_WIDTH = 26.0;
  const WIFI_WIDTH = 21.0;
  const DOT_RADIUS = 18.0;
  const DOT_X = [143, 202, 272, 331];
  const DOT_Y = [342, 372, 372, 342];
  const ARC_START = 151.5;
  const ARC_END = 388.5;
  const ARC_SWEEP = 237.0;
  const BASE_RING_SIZE = 26.0;
  const RIGHT_REGION_RATIO = 0.52;
  const LEFT_REGION_RATIO = 0.45;
  const MAX_WALK_DEPTH = 8;
  const MAX_DETACHED_NON_CC = 4;
  const DETACHED_NON_CC_TICKS = 6;
  const CLOCK_TEXT_RE = /^\d{1,2}:\d{2}/;
  const NO_ANIM_LAYER_KEYS = [
    "path",
    "fillColor",
    "strokeColor",
    "lineWidth",
    "hidden",
    "position",
    "bounds",
  ];

  // Fallback mapping when stock cellular type string isn't visible.
  const CELL_TYPE_MAP = {
    1: "1x",
    2: "GPRS",
    3: "E",
    4: "3G",
    5: "4G",
    6: "LTE",
    7: "LTE+",
    8: "5GE",
    9: "LTE-A",
    10: "5G",
    11: "5G+",
    12: "5G UW",
    13: "5G UC",
    14: "5GA",
  };
  const CELL_TEXT_RE = /^(5G(?:[A+]|(?:\s?(?:UW|UC)))?|LTE(?:[+-]?A?)?|4G\+?|3G|2G|E|GPRS|1x|SOS)$/i;

  const seenLogs = new Set();
  const classCache = new Map();
  const respondsCache = new Map();
  const darkCache = new Map();

  let active = true;
  let cfg = null;
  let barRecords = [];
  let hiddenGrabbers = [];
  let pendingBars = [];
  let pendingColors = [];
  let pendingFullGlobal = false;
  let scheduledFlushGen = -1;
  let scheduledFlushDelay = 999;
  let stateGen = 0;
  let nextBarId = 1;
  let recordSeq = 0;
  let timerTick = 0;
  let lastKnownClockCenterY = 0;
  let lastKnownBattAnchorDeltaX = null;
  let lastKnownNonCCDark = false;
  let ccDismissing = false;
  let cachedNoAnimActions = null;
  let lastKnownState = {
    pct: 100,
    charging: false,
    lowPower: false,
    wifi: -1,
    cellBars: 0,
    cellType: 0,
    cellText: "",
    airplane: false,
    hasData: false,
  };

  function DEG(d) {
    return (d * Math.PI) / 180.0;
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function logOnce(key, msg) {
    if (seenLogs.has(key)) return;
    seenLogs.add(key);
    try {
      log(LOG_PREFIX + msg);
    } catch (_) {}
  }

  function safeClass(name) {
    if (classCache.has(name)) return classCache.get(name);
    let c = null;
    try {
      c = cls(name) || null;
    } catch (_) {
      c = null;
    }
    classCache.set(name, c);
    return c;
  }

  function safeCall(obj, sel, ...args) {
    if (!obj) return null;
    try {
      return obj.call(sel, ...args);
    } catch (_) {
      return null;
    }
  }

  function getClassName(obj) {
    if (!obj) return "";
    try {
      const k = obj.call("class");
      return k ? String(k) : "";
    } catch (_) {
      return "";
    }
  }

  function responds(obj, sel) {
    if (!obj) return false;
    const cn = getClassName(obj);
    const cacheKey = cn ? cn + "|" + sel : "";
    if (cacheKey && respondsCache.has(cacheKey)) return respondsCache.get(cacheKey);
    let ok = false;
    try {
      ok = !!obj.call("respondsToSelector:", sel);
    } catch (_) {
      ok = false;
    }
    if (cacheKey) respondsCache.set(cacheKey, ok);
    return ok;
  }

  function equalObj(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    try {
      return !!safeCall(a, "isEqual:", b);
    } catch (_) {
      return false;
    }
  }

  function containsObj(list, target) {
    for (let i = 0; i < list.length; i++) {
      if (equalObj(list[i], target)) return true;
    }
    return false;
  }

  function registerGone(obj, sel, arg) {
    if (!obj) return;
    try {
      whenGone(obj, sel, arg);
    } catch (_) {}
  }

  function installHook(className, sel, fn) {
    try {
      if (!safeClass(className)) return false;
      return !!hook(className, sel, fn);
    } catch (e) {
      logOnce("hook:" + className + ":" + sel, "hook failed " + className + "." + sel + " (" + String(e) + ")");
      return false;
    }
  }

  // ---------------- Preferences ----------------
  function parseBool(key, def) {
    const raw = pref(key);
    if (raw === null || raw === undefined || raw === "") return def;
    if (typeof raw === "boolean") return raw;
    if (typeof raw === "number") return raw !== 0;
    const s = String(raw).toLowerCase();
    if (s === "true" || s === "1" || s === "yes") return true;
    if (s === "false" || s === "0" || s === "no") return false;
    return def;
  }

  function parseNumber(key, def, lo, hi) {
    const raw = pref(key);
    if (raw === null || raw === undefined || raw === "" || typeof raw === "boolean") return def;
    const n = Number(raw);
    return Number.isFinite(n) ? clamp(n, lo, hi) : def;
  }

  function parseHexColor(raw) {
    const fallback = [1, 1, 1, 1];
    if (typeof raw !== "string") return fallback;
    const h = raw.trim().replace(/^#/, "");
    if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(h)) return fallback;
    const val = parseInt(h, 16);
    if (h.length === 8) {
      return [((val >>> 16) & 0xff) / 255, ((val >>> 8) & 0xff) / 255, (val & 0xff) / 255, ((val >>> 24) & 0xff) / 255];
    }
    return [((val >>> 16) & 0xff) / 255, ((val >>> 8) & 0xff) / 255, (val & 0xff) / 255, 1.0];
  }

  function readPrefs() {
    const alignRaw = String(pref("alignMode") || "");
    let alignMode = "right_center";
    if (alignRaw.indexOf("Next to") >= 0 || alignRaw.indexOf("紧跟") >= 0) alignMode = "next_to_island";

    const backdropRaw = String(pref("ringBackdrop") || "");
    let ringBackdrop = "none";
    if (backdropRaw.indexOf("Dark Pill") >= 0 || backdropRaw.indexOf("胶囊") >= 0) ringBackdrop = "dark_pill";

    const simRaw = String(pref("simMode") || "");
    let simMode = "primary";
    if (simRaw.indexOf("Secondary") >= 0 || simRaw.indexOf("副卡") >= 0) simMode = "secondary";
    else if (simRaw.indexOf("Strongest") >= 0 || simRaw.indexOf("较强") >= 0) simMode = "strongest";

    const ccRaw = String(pref("ccBehavior") || "");
    let ccBehavior = "expand";
    if (ccRaw.indexOf("Keep") >= 0 || ccRaw.indexOf("保持") >= 0) ccBehavior = "keep";

    const colorRaw = String(pref("colorMode") || "");
    let colorMode = "duo";
    if (colorRaw.indexOf("Duo Dynamic") >= 0 || colorRaw.indexOf("电量变色") >= 0) colorMode = "duo_dynamic";
    else if (colorRaw.indexOf("Duo Style") >= 0 || colorRaw.indexOf("Duo 风格") >= 0) colorMode = "duo";
    else if (colorRaw.indexOf("Auto") >= 0 || colorRaw.indexOf("自适应") >= 0) colorMode = "auto";
    else if (colorRaw.indexOf("White") >= 0 || colorRaw.indexOf("纯白") >= 0) colorMode = "white";
    else if (colorRaw.indexOf("Black") >= 0 || colorRaw.indexOf("纯黑") >= 0) colorMode = "black";
    else if (colorRaw.indexOf("Custom") >= 0 || colorRaw.indexOf("自定义") >= 0) colorMode = "custom";

    const customHex = String(pref("customColor") || "FFFFFF");
    return {
      alignMode,
      islandGap: parseNumber("islandGap", 6, 0, 80),
      lockHorizontalX: parseBool("lockHorizontalX", true),
      ringBackdrop,
      ccBehavior,
      showPercent: parseBool("showPercent", true),
      showBolt: parseBool("showBolt", true),
      showCellType: parseBool("showCellType", true),
      simMode,
      colorMode,
      customHex,
      customRGBA: parseHexColor(customHex),
      scale: parseNumber("scale", 100, 60, 160) / 100.0,
      offsetX: parseNumber("offsetX", 0, -80, 80),
      offsetY: parseNumber("offsetY", 0, -20, 20),
      hideLSGrabber: parseBool("hideLSGrabber", false),
    };
  }

  // ---------------- Color Helpers ----------------
  function makeColor(r, g, b, a) {
    const UIColor = safeClass("UIColor");
    if (!UIColor) return null;
    return safeCall(UIColor, "colorWithRed:green:blue:alpha:", r, g, b, a);
  }

  function makeWhite(w, a) {
    const UIColor = safeClass("UIColor");
    if (!UIColor) return null;
    return safeCall(UIColor, "colorWithWhite:alpha:", w, a);
  }

  function colorKey(uiColor) {
    if (!uiColor) return "null";
    try {
      return String(uiColor);
    } catch (_) {
      return "obj";
    }
  }

  // Never call UIColor getRed:green:blue:alpha: (out-pointers are unsupported in JS).
  function isColorDark(uiColor) {
    if (!uiColor) return false;
    const key = colorKey(uiColor);
    if (darkCache.has(key)) return darkCache.get(key);

    let dark = false;
    let resolved = false;
    const CIColor = safeClass("CIColor");
    if (CIColor) {
      const alloc = safeCall(CIColor, "alloc");
      const ci = alloc ? safeCall(alloc, "initWithColor:", uiColor) : null;
      if (ci && responds(ci, "red") && responds(ci, "green") && responds(ci, "blue")) {
        const r = Number(safeCall(ci, "red"));
        const g = Number(safeCall(ci, "green"));
        const b = Number(safeCall(ci, "blue"));
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
          dark = 0.299 * r + 0.587 * g + 0.114 * b < 0.5;
          resolved = true;
        }
      }
    }

    if (!resolved) {
      const mRgb = key.match(/ColorSpace\S*\s+([\d.eE+-]+)\s+([\d.eE+-]+)\s+([\d.eE+-]+)(?:\s+([\d.eE+-]+))?/);
      if (mRgb) {
        const r = Number(mRgb[1]);
        const g = Number(mRgb[2]);
        const b = Number(mRgb[3]);
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
          dark = 0.299 * r + 0.587 * g + 0.114 * b < 0.5;
          resolved = true;
        }
      } else {
        const mGray = key.match(/Gray\w*\s+([\d.eE+-]+)(?:\s+([\d.eE+-]+))?/);
        if (mGray) {
          const w = Number(mGray[1]);
          if (Number.isFinite(w)) {
            dark = w < 0.5;
            resolved = true;
          }
        }
      }
    }

    if (darkCache.size > 64) darkCache.clear();
    darkCache.set(key, dark);
    return dark;
  }

  function readBarStyleColor(bar) {
    if (!bar || !responds(bar, "styleAttributes")) return null;
    const attrs = safeCall(bar, "styleAttributes");
    if (!attrs) return null;
    if (responds(attrs, "textColor")) {
      const tc = safeCall(attrs, "textColor");
      if (tc) return tc;
    }
    if (responds(attrs, "valueForKey:")) {
      const tc = safeCall(attrs, "valueForKey:", "textColor");
      if (tc) return tc;
    }
    return null;
  }

  function isBarAndWindowVisible(bar, win) {
    if (!bar || !win) return false;
    if (safeCall(win, "isHidden") || safeCall(bar, "isHidden")) return false;
    const wa = Number(safeCall(win, "alpha"));
    const ba = Number(safeCall(bar, "alpha"));
    return (!Number.isFinite(wa) || wa > 0.01) && (!Number.isFinite(ba) || ba > 0.01);
  }

  function resolveTint(bar, sigColor, rightLblColor, anyLblColor, rec) {
    if (cfg.colorMode === "white") return makeWhite(1, 1);
    if (cfg.colorMode === "black") return makeWhite(0, 1);
    if (cfg.colorMode === "custom") {
      const rgba = cfg.customRGBA;
      return makeColor(rgba[0], rgba[1], rgba[2], rgba[3]);
    }
    // Control Center compact bar (C): ignore SBControlCenterWindow's hardcoded white and follow underlying non-CC dark/light state.
    if (rec && (rec.isCCBar || rec.inCC) && !rec.expanded) {
      return makeWhite(lastKnownNonCCDark ? 0 : 1, 1);
    }
    if (rec && rec.dismissInheritedColor) return rec.dismissInheritedColor;
    // Per-bar independent styleAttributes().textColor cache (never shared globally across bars).
    const barStyle = readBarStyleColor(bar);
    if (barStyle && rec) {
      if (rec.cachedStyleTextColor && colorKey(barStyle) !== colorKey(rec.cachedStyleTextColor)) {
        rec.styleColor = null;
      }
      rec.cachedStyleTextColor = barStyle;
    }
    const barFg = responds(bar, "foregroundColor") ? safeCall(bar, "foregroundColor") : null;
    const resolved =
      (rec && rec.styleColor) ||
      barStyle ||
      barFg ||
      (rec && rec.cachedStyleTextColor) ||
      sigColor ||
      rightLblColor ||
      anyLblColor ||
      makeWhite(1, 1);
    const curWin = safeCall(bar, "window");
    if (
      rec &&
      !rec.isCCBar &&
      !rec.inCC &&
      curWin &&
      !isCCClassName(getClassName(curWin)) &&
      isBarAndWindowVisible(bar, curWin)
    ) {
      lastKnownNonCCDark = isColorDark(resolved);
    }
    return resolved;
  }

  function isAdaptiveColorMode() {
    return cfg.colorMode === "auto" || cfg.colorMode === "duo" || cfg.colorMode === "duo_dynamic";
  }

  function resolveBatteryColor(state, activeColor) {
    if (state.charging) return makeColor(52 / 255, 199 / 255, 89 / 255, 1.0);
    if (state.lowPower) return makeColor(255 / 255, 204 / 255, 0 / 255, 1.0);
    if (state.pct <= 20) return makeColor(255 / 255, 59 / 255, 48 / 255, 1.0);
    if (cfg.colorMode === "duo") return makeColor(52 / 255, 199 / 255, 89 / 255, 1.0);
    if (cfg.colorMode === "duo_dynamic") {
      return state.pct > 50
        ? makeColor(52 / 255, 199 / 255, 89 / 255, 1.0)
        : makeColor(255 / 255, 159 / 255, 10 / 255, 1.0);
    }
    return activeColor;
  }

  // ---------------- Status Data ----------------
  function extractCellular(entry) {
    if (!entry) return { enabled: false, bars: 0, type: 0 };
    const enabled = responds(entry, "isEnabled") ? !!safeCall(entry, "isEnabled") : false;
    if (!enabled) return { enabled: false, bars: 0, type: 0 };
    const rawBars = responds(entry, "displayValue") ? Number(safeCall(entry, "displayValue")) : 0;
    const rawType = responds(entry, "type") ? Number(safeCall(entry, "type")) : 0;
    return {
      enabled: true,
      bars: Number.isFinite(rawBars) ? clamp(Math.round(rawBars), 0, 4) : 0,
      type: Number.isFinite(rawType) ? Math.round(rawType) : 0,
    };
  }

  function readLowPowerMode() {
    const procCls = safeClass("NSProcessInfo");
    if (!procCls) return false;
    const proc = safeCall(procCls, "processInfo");
    if (!proc) return false;
    if (responds(proc, "isLowPowerModeEnabled")) return !!safeCall(proc, "isLowPowerModeEnabled");
    return false;
  }

  function readStatusData(bar, stockCellText) {
    let data = null;
    if (responds(bar, "currentData")) data = safeCall(bar, "currentData");
    if (!data && responds(bar, "currentAggregatedData")) data = safeCall(bar, "currentAggregatedData");

    const next = {
      pct: lastKnownState.pct,
      charging: lastKnownState.charging,
      lowPower: readLowPowerMode(),
      wifi: lastKnownState.wifi,
      cellBars: lastKnownState.cellBars,
      cellType: lastKnownState.cellType,
      cellText: "",
      airplane: lastKnownState.airplane,
      hasData: lastKnownState.hasData,
    };

    let hasValidBatt = false;
    if (data) {
      const batt = responds(data, "mainBatteryEntry") ? safeCall(data, "mainBatteryEntry") : null;
      if (batt) {
        const battEnabled = responds(batt, "isEnabled") ? !!safeCall(batt, "isEnabled") : true;
        const cap = responds(batt, "capacity") ? Number(safeCall(batt, "capacity")) : NaN;
        if (battEnabled && Number.isFinite(cap) && (cap > 0 || !lastKnownState.hasData || lastKnownState.pct === 0)) {
          hasValidBatt = true;
          next.hasData = true;
          next.pct = clamp(Math.round(cap), 0, 100);
          if (responds(batt, "state")) next.charging = Number(safeCall(batt, "state")) !== 0;
          if (responds(batt, "saverModeActive") && safeCall(batt, "saverModeActive")) next.lowPower = true;
        }
      }

      const wifiEntry = responds(data, "wifiEntry") ? safeCall(data, "wifiEntry") : null;
      if (wifiEntry && responds(wifiEntry, "isEnabled")) {
        if (safeCall(wifiEntry, "isEnabled")) {
          const wv = responds(wifiEntry, "displayValue") ? Number(safeCall(wifiEntry, "displayValue")) : 0;
          next.wifi = Number.isFinite(wv) ? clamp(Math.round(wv), 0, 3) : 0;
        } else if (hasValidBatt || !lastKnownState.hasData) {
          next.wifi = -1;
        }
      }

      const airEntry = responds(data, "airplaneModeEntry") ? safeCall(data, "airplaneModeEntry") : null;
      let air = false;
      if (airEntry && responds(airEntry, "isEnabled")) air = !!safeCall(airEntry, "isEnabled");

      const c1 = responds(data, "cellularEntry") ? extractCellular(safeCall(data, "cellularEntry")) : { enabled: false, bars: 0, type: 0 };
      const c2 = responds(data, "secondaryCellularEntry")
        ? extractCellular(safeCall(data, "secondaryCellularEntry"))
        : { enabled: false, bars: 0, type: 0 };

      if (hasValidBatt || c1.enabled || c2.enabled || air || !lastKnownState.hasData) {
        let chosen = { enabled: false, bars: 0, type: 0 };
        if (cfg.simMode === "secondary") {
          chosen = c2.enabled ? c2 : c1.enabled ? c1 : chosen;
        } else if (cfg.simMode === "strongest") {
          if (c1.enabled && c2.enabled) chosen = c2.bars > c1.bars ? c2 : c1;
          else chosen = c1.enabled ? c1 : c2.enabled ? c2 : chosen;
        } else {
          chosen = c1.enabled ? c1 : c2.enabled ? c2 : chosen;
        }

        next.cellBars = chosen.enabled ? chosen.bars : 0;
        next.cellType = chosen.enabled ? chosen.type : 0;
        // If cellular entry is enabled, clear airplane mode unless explicitly enabled.
        if (chosen.enabled && !airEntry) air = false;
        next.airplane = air;
      }
    }

    if (stockCellText) next.cellText = stockCellText;
    else if (next.cellType && CELL_TYPE_MAP[next.cellType]) next.cellText = CELL_TYPE_MAP[next.cellType];
    else if (lastKnownState.cellText && next.cellBars > 0 && !next.airplane && !hasValidBatt) next.cellText = lastKnownState.cellText;
    else next.cellText = "";

    if (hasValidBatt || !lastKnownState.hasData) {
      lastKnownState = {
        pct: next.pct,
        charging: next.charging,
        lowPower: next.lowPower,
        wifi: next.wifi,
        cellBars: next.cellBars,
        cellType: next.cellType,
        cellText: next.cellText,
        airplane: next.airplane,
        hasData: next.hasData || hasValidBatt,
      };
    }
    return next;
  }

  // ---------------- Path Builders (436x436 Design Space) ----------------
  function makeCoord(sz) {
    const s = sz / DESIGN_SIZE;
    const half = sz / 2.0;
    return {
      s,
      X: (v) => half + (v - DESIGN_CX) * s,
      Y: (v) => half + (v - DESIGN_CY) * s,
    };
  }

  function makeArcPath(cx, cy, radius, a0Deg, a1Deg) {
    const UIBezierPath = safeClass("UIBezierPath");
    return safeCall(
      UIBezierPath,
      "bezierPathWithArcCenter:radius:startAngle:endAngle:clockwise:",
      [cx, cy],
      radius,
      DEG(a0Deg),
      DEG(a1Deg),
      true
    );
  }

  function combinePaths(paths) {
    if (!paths || !paths.length) return null;
    const base = paths[0];
    for (let i = 1; i < paths.length; i++) {
      safeCall(base, "appendPath:", paths[i]);
    }
    return base;
  }

  function makeCirclePath(cx, cy, radius) {
    const UIBezierPath = safeClass("UIBezierPath");
    return safeCall(UIBezierPath, "bezierPathWithOvalInRect:", [cx - radius, cy - radius, radius * 2, radius * 2]);
  }

  function makeWifiArcPath(which, c) {
    const UIBezierPath = safeClass("UIBezierPath");
    const p = safeCall(UIBezierPath, "bezierPath");
    if (which === 1) {
      safeCall(p, "moveToPoint:", [c.X(171), c.Y(194)]);
      safeCall(p, "addCurveToPoint:controlPoint1:controlPoint2:", [c.X(304), c.Y(194)], [c.X(205), c.Y(160)], [c.X(269), c.Y(160)]);
    } else {
      safeCall(p, "moveToPoint:", [c.X(199), c.Y(224)]);
      safeCall(p, "addCurveToPoint:controlPoint1:controlPoint2:", [c.X(277), c.Y(224)], [c.X(220), c.Y(203)], [c.X(256), c.Y(203)]);
    }
    return p;
  }

  function makeWifiDropPath(c) {
    const UIBezierPath = safeClass("UIBezierPath");
    const tp = safeCall(UIBezierPath, "bezierPath");
    safeCall(tp, "moveToPoint:", [c.X(237), c.Y(238)]);
    safeCall(tp, "addCurveToPoint:controlPoint1:controlPoint2:", [c.X(215), c.Y(255)], [c.X(223), c.Y(238)], [c.X(215), c.Y(247)]);
    safeCall(tp, "addCurveToPoint:controlPoint1:controlPoint2:", [c.X(233), c.Y(279)], [c.X(215), c.Y(262)], [c.X(226), c.Y(273)]);
    safeCall(tp, "addCurveToPoint:controlPoint1:controlPoint2:", [c.X(242), c.Y(279)], [c.X(236), c.Y(282)], [c.X(239), c.Y(282)]);
    safeCall(tp, "addCurveToPoint:controlPoint1:controlPoint2:", [c.X(260), c.Y(255)], [c.X(249), c.Y(273)], [c.X(260), c.Y(262)]);
    safeCall(tp, "addCurveToPoint:controlPoint1:controlPoint2:", [c.X(237), c.Y(238)], [c.X(260), c.Y(247)], [c.X(251), c.Y(238)]);
    safeCall(tp, "closePath");
    return tp;
  }

  function makeAirplanePath(c) {
    const YA = (v) => c.Y(v - 18.0);
    const UIBezierPath = safeClass("UIBezierPath");
    const p = safeCall(UIBezierPath, "bezierPath");
    safeCall(p, "moveToPoint:", [c.X(237), YA(143)]);
    safeCall(p, "addCurveToPoint:controlPoint1:controlPoint2:", [c.X(225), YA(163)], [c.X(230), YA(143)], [c.X(226), YA(151)]);
    safeCall(p, "addLineToPoint:", [c.X(221), YA(205)]);
    safeCall(p, "addLineToPoint:", [c.X(165), YA(239)]);
    safeCall(p, "addCurveToPoint:controlPoint1:controlPoint2:", [c.X(156), YA(257)], [c.X(157), YA(244)], [c.X(154), YA(251)]);
    safeCall(p, "addCurveToPoint:controlPoint1:controlPoint2:", [c.X(174), YA(261)], [c.X(158), YA(263)], [c.X(166), YA(264)]);
    safeCall(p, "addLineToPoint:", [c.X(221), YA(244)]);
    safeCall(p, "addLineToPoint:", [c.X(220), YA(278)]);
    safeCall(p, "addLineToPoint:", [c.X(196), YA(297)]);
    safeCall(p, "addCurveToPoint:controlPoint1:controlPoint2:", [c.X(193), YA(311)], [c.X(191), YA(301)], [c.X(190), YA(307)]);
    safeCall(p, "addCurveToPoint:controlPoint1:controlPoint2:", [c.X(207), YA(312)], [c.X(196), YA(315)], [c.X(202), YA(314)]);
    safeCall(p, "addLineToPoint:", [c.X(237), YA(300)]);
    safeCall(p, "addLineToPoint:", [c.X(267), YA(312)]);
    safeCall(p, "addCurveToPoint:controlPoint1:controlPoint2:", [c.X(281), YA(311)], [c.X(272), YA(314)], [c.X(278), YA(315)]);
    safeCall(p, "addCurveToPoint:controlPoint1:controlPoint2:", [c.X(278), YA(297)], [c.X(284), YA(307)], [c.X(283), YA(301)]);
    safeCall(p, "addLineToPoint:", [c.X(254), YA(278)]);
    safeCall(p, "addLineToPoint:", [c.X(253), YA(244)]);
    safeCall(p, "addLineToPoint:", [c.X(300), YA(261)]);
    safeCall(p, "addCurveToPoint:controlPoint1:controlPoint2:", [c.X(318), YA(257)], [c.X(308), YA(264)], [c.X(316), YA(263)]);
    safeCall(p, "addCurveToPoint:controlPoint1:controlPoint2:", [c.X(309), YA(239)], [c.X(320), YA(251)], [c.X(317), YA(244)]);
    safeCall(p, "addLineToPoint:", [c.X(253), YA(205)]);
    safeCall(p, "addLineToPoint:", [c.X(249), YA(163)]);
    safeCall(p, "addCurveToPoint:controlPoint1:controlPoint2:", [c.X(237), YA(143)], [c.X(248), YA(151)], [c.X(244), YA(143)]);
    safeCall(p, "closePath");
    return p;
  }

  function makeBoltPath(left, top, w, h) {
    const UIBezierPath = safeClass("UIBezierPath");
    const p = safeCall(UIBezierPath, "bezierPath");
    safeCall(p, "moveToPoint:", [left + w * 0.60, top + h * 0.00]);
    safeCall(p, "addLineToPoint:", [left + w * 0.05, top + h * 0.56]);
    safeCall(p, "addLineToPoint:", [left + w * 0.44, top + h * 0.56]);
    safeCall(p, "addLineToPoint:", [left + w * 0.34, top + h * 1.00]);
    safeCall(p, "addLineToPoint:", [left + w * 0.95, top + h * 0.42]);
    safeCall(p, "addLineToPoint:", [left + w * 0.54, top + h * 0.42]);
    safeCall(p, "closePath");
    return p;
  }

  function setLayerPath(layer, bezierPath) {
    if (!layer) return;
    if (!bezierPath) {
      safeCall(layer, "setHidden:", true);
      return;
    }
    const cgPath = safeCall(bezierPath, "CGPath");
    if (cgPath) safeCall(layer, "setPath:", cgPath);
    safeCall(layer, "setHidden:", false);
  }

  function setLayerStroke(layer, uiColor, lineWidth) {
    if (!layer || !uiColor) return;
    const cg = safeCall(uiColor, "CGColor");
    if (cg) safeCall(layer, "setStrokeColor:", cg);
    if (lineWidth !== undefined) safeCall(layer, "setLineWidth:", lineWidth);
  }

  function setLayerFill(layer, uiColor) {
    if (!layer || !uiColor) return;
    const cg = safeCall(uiColor, "CGColor");
    if (cg) safeCall(layer, "setFillColor:", cg);
  }

  // ---------------- Widget Construction & Rendering ----------------
  function removeOrphanContainers(host) {
    const subs = safeCall(host, "subviews");
    if (!subs || !subs.length) return false;
    let removed = false;
    for (let i = 0; i < subs.length; i++) {
      const v = subs[i];
      if (safeCall(v, "tag") === DUO_TAG) {
        safeCall(v, "removeFromSuperview");
        removed = true;
      }
    }
    return removed;
  }

  function getNoAnimLayerActions() {
    if (cachedNoAnimActions) return cachedNoAnimActions;
    const DictCls = safeClass("NSMutableDictionary");
    const NullCls = safeClass("NSNull");
    if (!DictCls || !NullCls || !responds(NullCls, "null")) return null;
    const nullObj = safeCall(NullCls, "null");
    if (!nullObj) return null;
    let dict = null;
    if (responds(DictCls, "dictionary")) {
      dict = safeCall(DictCls, "dictionary");
    } else if (responds(DictCls, "new")) {
      dict = safeCall(DictCls, "new");
    }
    if (!dict || !responds(dict, "setObject:forKey:")) return null;
    for (let i = 0; i < NO_ANIM_LAYER_KEYS.length; i++) {
      safeCall(dict, "setObject:forKey:", nullObj, NO_ANIM_LAYER_KEYS[i]);
    }
    cachedNoAnimActions = dict;
    return dict;
  }

  function createShapeLayer(parentLayer, isStroke) {
    const CAShapeLayer = safeClass("CAShapeLayer");
    const l = safeCall(CAShapeLayer, "layer");
    safeCall(l, "setFillColor:", null);
    safeCall(l, "setStrokeColor:", null);
    if (isStroke) safeCall(l, "setLineCap:", "round");
    const noAnim = getNoAnimLayerActions();
    if (noAnim && responds(l, "setActions:")) {
      safeCall(l, "setActions:", noAnim);
    }
    safeCall(parentLayer, "addSublayer:", l);
    return l;
  }

  function createLabel(parentView) {
    const UILabel = safeClass("UILabel");
    const lb = safeCall(UILabel, "new");
    safeCall(lb, "setBackgroundColor:", safeCall(safeClass("UIColor"), "clearColor"));
    safeCall(lb, "setTextAlignment:", 1); // NSTextAlignmentCenter
    safeCall(lb, "setNumberOfLines:", 1);
    safeCall(lb, "setAdjustsFontSizeToFitWidth:", true);
    safeCall(lb, "setMinimumScaleFactor:", 0.55);
    safeCall(lb, "setUserInteractionEnabled:", false);
    safeCall(parentView, "addSubview:", lb);
    return lb;
  }

  function makePillPath(cx, cy, pillW, pillH) {
    const UIBezierPath = safeClass("UIBezierPath");
    const p = safeCall(UIBezierPath, "bezierPath");
    const r = pillH / 2.0;
    const halfStraight = Math.max(0, pillW / 2.0 - r);
    const leftCX = cx - halfStraight;
    const rightCX = cx + halfStraight;
    safeCall(p, "addArcWithCenter:radius:startAngle:endAngle:clockwise:", [rightCX, cy], r, -Math.PI / 2.0, Math.PI / 2.0, true);
    safeCall(p, "addArcWithCenter:radius:startAngle:endAngle:clockwise:", [leftCX, cy], r, Math.PI / 2.0, (3.0 * Math.PI) / 2.0, true);
    safeCall(p, "closePath");
    return p;
  }

  function createWidget(host) {
    const hadOrphan = removeOrphanContainers(host);
    const container = safeCall(safeClass("UIView"), "new");
    safeCall(container, "setTag:", DUO_TAG);
    safeCall(container, "setOpaque:", false);
    safeCall(container, "setUserInteractionEnabled:", false);
    safeCall(container, "setClipsToBounds:", false);
    safeCall(container, "setAutoresizingMask:", 0); // UIViewAutoresizingNone
    safeCall(container, "setBackgroundColor:", safeCall(safeClass("UIColor"), "clearColor"));
    safeCall(container, "setHidden:", true);
    safeCall(host, "addSubview:", container);
    registerGone(container, "setHidden:", 1);

    const rootLayer = safeCall(container, "layer");
    const backdrop = createShapeLayer(rootLayer, false);
    safeCall(backdrop, "setHidden:", true);
    const layers = {
      backdrop,
      track: createShapeLayer(rootLayer, true),
      progress: createShapeLayer(rootLayer, true),
      dotInactive: createShapeLayer(rootLayer, false),
      dotActive: createShapeLayer(rootLayer, false),
      wifiInactive: createShapeLayer(rootLayer, true),
      wifiActive: createShapeLayer(rootLayer, true),
      wifiDrop: createShapeLayer(rootLayer, false),
      plane: createShapeLayer(rootLayer, false),
      bolt: createShapeLayer(rootLayer, false),
    };
    const labels = {
      pct: createLabel(container),
      net: createLabel(container),
    };
    return { container, layers, labels, hadOrphan };
  }

  function renderWidget(rec, state, tint, sz) {
    const showBoltNow = !!(state.charging && cfg.showBolt);
    const showPctNow = !!(cfg.showPercent && !showBoltNow);
    const wifiConnected = state.wifi >= 0;
    const cellText = !wifiConnected && !state.airplane && cfg.showCellType ? state.cellText : "";
    const tKey = colorKey(tint);
    const renderKey = [
      sz,
      state.pct,
      state.charging ? 1 : 0,
      state.lowPower ? 1 : 0,
      state.wifi,
      state.cellBars,
      state.airplane ? 1 : 0,
      cellText,
      tKey,
      cfg.colorMode,
      cfg.ringBackdrop,
      showPctNow ? 1 : 0,
      showBoltNow ? 1 : 0,
      cfg.showCellType ? 1 : 0,
    ].join("|");

    if (rec.lastRenderKey === renderKey) return;
    rec.lastRenderKey = renderKey;
    rec.lastRenderedTint = tint;

    const c = makeCoord(sz);
    const useDarkPill = cfg.ringBackdrop === "dark_pill";
    const dark = useDarkPill && isAdaptiveColorMode() ? false : isColorDark(tint);
    const activeCol = useDarkPill && isAdaptiveColorMode() ? makeWhite(1, 1) : tint || makeWhite(dark ? 0 : 1, 1);
    const inactiveCol = dark ? makeWhite(0, 0x38 / 255.0) : makeWhite(1, 0x55 / 255.0);
    const battCol = resolveBatteryColor(state, activeCol);

    const cx = c.X(DESIGN_CX);
    const cy = c.Y(DESIGN_CY);
    const r = RING_RADIUS * c.s;
    const ringW = RING_WIDTH * c.s;
    const lvl = clamp(state.pct / 100.0, 0.0, 1.0);
    const L = rec.layers;
    const LB = rec.labels;
    const UIFont = safeClass("UIFont");

    if (L.backdrop) {
      if (useDarkPill) {
        setLayerFill(L.backdrop, makeColor(0, 0, 0, 0.72));
        setLayerPath(L.backdrop, makePillPath(sz / 2.0, sz / 2.0, sz + 8.0, sz + 4.0));
      } else {
        safeCall(L.backdrop, "setHidden:", true);
      }
    }

    // 1) Battery ring & top percentage OR solo centered charging bolt
    if (!showPctNow && !showBoltNow) {
      setLayerStroke(L.track, inactiveCol, ringW);
      setLayerPath(L.track, makeArcPath(cx, cy, r, ARC_START, ARC_END));
      if (lvl > 0) {
        setLayerStroke(L.progress, battCol, ringW);
        setLayerPath(L.progress, makeArcPath(cx, cy, r, ARC_START, ARC_START + ARC_SWEEP * lvl));
      } else {
        safeCall(L.progress, "setHidden:", true);
      }
      safeCall(LB.pct, "setHidden:", true);
      safeCall(L.bolt, "setHidden:", true);
    } else {
      let leftTopEnd = 236.0;
      let rightTopStart = 304.0;
      if (showBoltNow) {
        // Tighter 46-degree gap framing the solo centered lightning bolt.
        leftTopEnd = 247.0;
        rightTopStart = 293.0;
      } else if (state.pct >= 100) {
        leftTopEnd = 229.0;
        rightTopStart = 311.0;
      }

      const trackPaths = [
        makeArcPath(cx, cy, r, ARC_START, leftTopEnd),
        makeArcPath(cx, cy, r, rightTopStart, ARC_END),
      ];
      setLayerStroke(L.track, inactiveCol, ringW);
      setLayerPath(L.track, combinePaths(trackPaths));

      const progEnd = ARC_START + ARC_SWEEP * lvl;
      const progPaths = [];
      if (progEnd > ARC_START && lvl > 0) {
        progPaths.push(makeArcPath(cx, cy, r, ARC_START, Math.min(progEnd, leftTopEnd)));
      }
      if (progEnd > rightTopStart) {
        progPaths.push(makeArcPath(cx, cy, r, rightTopStart, Math.min(progEnd, ARC_END)));
      }
      if (progPaths.length > 0) {
        setLayerStroke(L.progress, battCol, ringW);
        setLayerPath(L.progress, combinePaths(progPaths));
      } else {
        safeCall(L.progress, "setHidden:", true);
      }

      if (showBoltNow) {
        safeCall(LB.pct, "setHidden:", true);
        const boltW = 64 * c.s;
        const boltH = 96 * c.s;
        setLayerFill(L.bolt, battCol);
        setLayerPath(L.bolt, makeBoltPath(c.X(DESIGN_CX) - boltW / 2.0, c.Y(56) - boltH / 2.0, boltW, boltH));
      } else {
        const pctText = String(state.pct);
        const pctFontSize = 90 * c.s;
        const pctFont = safeCall(UIFont, "boldSystemFontOfSize:", pctFontSize);
        if (pctFont) safeCall(LB.pct, "setFont:", pctFont);
        safeCall(LB.pct, "setTextColor:", activeCol);
        safeCall(LB.pct, "setText:", pctText);

        const estH = 108 * c.s;
        let tw = (pctText.length * 52 + 8) * c.s;
        const fit = safeCall(LB.pct, "sizeThatFits:", [210 * c.s, estH]);
        if (fit && fit[0] > 0) tw = clamp(fit[0] + 4 * c.s, 42 * c.s, 175 * c.s);

        const boxW = Math.max(tw, 80 * c.s);
        safeCall(LB.pct, "setFrame:", [c.X(DESIGN_CX) - boxW / 2.0, c.Y(60) - estH / 2.0, boxW, estH]);
        safeCall(LB.pct, "setHidden:", false);
        safeCall(L.bolt, "setHidden:", true);
      }
    }

    // 2) Cellular dots (4 dots; all dimmed in airplane mode)
    const shownCell = state.airplane ? 0 : state.cellBars;
    const activeDots = [];
    const inactiveDots = [];
    for (let i = 0; i < 4; i++) {
      const dp = makeCirclePath(c.X(DOT_X[i]), c.Y(DOT_Y[i]), DOT_RADIUS * c.s);
      if (shownCell > i) activeDots.push(dp);
      else inactiveDots.push(dp);
    }
    setLayerFill(L.dotActive, activeCol);
    setLayerPath(L.dotActive, combinePaths(activeDots));
    setLayerFill(L.dotInactive, inactiveCol);
    setLayerPath(L.dotInactive, combinePaths(inactiveDots));

    // 3) Center indicator (Wi-Fi / Airplane / Cellular Type)
    if (wifiConnected) {
      const wAct = [];
      const wInact = [];
      (state.wifi >= 2 ? wAct : wInact).push(makeWifiArcPath(1, c));
      (state.wifi >= 1 ? wAct : wInact).push(makeWifiArcPath(2, c));
      const wifiW = WIFI_WIDTH * c.s;
      setLayerStroke(L.wifiActive, activeCol, wifiW);
      setLayerPath(L.wifiActive, combinePaths(wAct));
      setLayerStroke(L.wifiInactive, inactiveCol, wifiW);
      setLayerPath(L.wifiInactive, combinePaths(wInact));
      setLayerFill(L.wifiDrop, activeCol);
      setLayerPath(L.wifiDrop, makeWifiDropPath(c));
      safeCall(L.plane, "setHidden:", true);
      safeCall(LB.net, "setHidden:", true);
    } else if (state.airplane) {
      safeCall(L.wifiActive, "setHidden:", true);
      safeCall(L.wifiInactive, "setHidden:", true);
      safeCall(L.wifiDrop, "setHidden:", true);
      safeCall(LB.net, "setHidden:", true);
      setLayerFill(L.plane, activeCol);
      setLayerPath(L.plane, makeAirplanePath(c));
    } else if (cellText) {
      safeCall(L.wifiActive, "setHidden:", true);
      safeCall(L.wifiInactive, "setHidden:", true);
      safeCall(L.wifiDrop, "setHidden:", true);
      safeCall(L.plane, "setHidden:", true);
      const netFontSize = (cellText.length <= 2 ? 124 : cellText.length <= 3 ? 104 : cellText.length <= 4 ? 86 : 72) * c.s;
      const netFont = safeCall(UIFont, "boldSystemFontOfSize:", netFontSize);
      if (netFont) safeCall(LB.net, "setFont:", netFont);
      safeCall(LB.net, "setTextColor:", activeCol);
      safeCall(LB.net, "setText:", cellText);
      const nw = 220 * c.s;
      const nh = 135 * c.s;
      safeCall(LB.net, "setFrame:", [c.X(DESIGN_CX) - nw / 2.0, c.Y(222) - nh / 2.0, nw, nh]);
      safeCall(LB.net, "setHidden:", false);
    } else {
      safeCall(L.wifiActive, "setHidden:", true);
      safeCall(L.wifiInactive, "setHidden:", true);
      safeCall(L.wifiDrop, "setHidden:", true);
      safeCall(L.plane, "setHidden:", true);
      safeCall(LB.net, "setHidden:", true);
    }
  }

  // ---------------- Status Bar View Tree Walker ----------------
  function isKnownGlyphClass(cn) {
    if (cn.indexOf("STUIStatusBar") !== 0) return false;
    return (
      cn.indexOf("Battery") >= 0 ||
      cn.indexOf("Wifi") >= 0 ||
      cn.indexOf("Cellular") >= 0 ||
      cn.indexOf("Signal") >= 0 ||
      cn.indexOf("AirplaneMode") >= 0
    );
  }

  function hasStatusPrefix(cn) {
    return (
      cn.indexOf("STUIStatusBar") === 0 ||
      cn.indexOf("_STUIStatusBar") === 0 ||
      cn.indexOf("_UIStatusBar") === 0 ||
      cn.indexOf("UIStatusBar") === 0
    );
  }

  function unionRect(a, b) {
    if (!a) return [b[0], b[1], b[2], b[3]];
    const x0 = Math.min(a[0], b[0]);
    const y0 = Math.min(a[1], b[1]);
    const x1 = Math.max(a[0] + a[2], b[0] + b[2]);
    const y1 = Math.max(a[1] + a[3], b[1] + b[3]);
    return [x0, y0, x1 - x0, y1 - y0];
  }

  function readSignalColor(sub, cn) {
    // Issue #65 guard: STUIStatusBarDualCellularSignalView has no activeColor selector.
    if (responds(sub, "activeColor")) {
      const c = safeCall(sub, "activeColor");
      if (c) return c;
    }
    if (cn.indexOf("DualCellular") >= 0 && responds(sub, "topSignalView")) {
      const top = safeCall(sub, "topSignalView");
      if (top && responds(top, "activeColor")) {
        const tc = safeCall(top, "activeColor");
        if (tc) return tc;
      }
    }
    return null;
  }

  function isCCClassName(cn) {
    return cn.indexOf("CCUI") === 0 || cn.indexOf("ControlCenter") >= 0;
  }

  function isLockClassName(cn) {
    return (
      cn.indexOf("CoverSheet") >= 0 ||
      cn.indexOf("CSCoverSheet") >= 0 ||
      cn.indexOf("LockScreen") >= 0 ||
      cn.indexOf("SBLock") === 0
    );
  }

  // Control Center's CCUIStatusBar owns two STUIStatusBars: a compact-trailing copy that sits exactly where the
  // SpringBoard bar is (alpha = 1 - progress, plus a scale transform) and an expanded one (mode 1, fades in).
  // iOS morphs between them in-process at full frame rate. So the ring belongs on the compact copy, and only the
  // expanded bar is handed back to the system — then the native crossfade carries the ring into the stock bar.
  function classifyBar(bar) {
    const out = { inCC: false, expanded: false, isLock: false, definitive: false, settled: false };
    const chain = [bar];
    let cur = safeCall(bar, "superview");
    for (let i = 0; i < 12 && cur; i++) {
      chain.push(cur);
      const cn = getClassName(cur);
      if (isCCClassName(cn)) out.inCC = true;
      if (isLockClassName(cn)) out.isLock = true;
      if (responds(cur, "expandedStatusBar")) {
        const exp = safeCall(cur, "expandedStatusBar");
        if (exp) {
          const expInner = responds(exp, "statusBar") ? safeCall(exp, "statusBar") : null;
          out.inCC = true;
          out.expanded = containsObj(chain, exp) || !!(expInner && equalObj(expInner, bar));
          out.definitive = true;
          out.settled = true;
          return out;
        }
      }
      cur = safeCall(cur, "superview");
    }
    const win = safeCall(bar, "window");
    if (win) {
      const winCn = getClassName(win);
      if (isCCClassName(winCn)) out.inCC = true;
      if (isLockClassName(winCn)) out.isLock = true;
    }
    if (out.inCC) {
      let m = responds(bar, "mode") ? Number(safeCall(bar, "mode")) : NaN;
      if (!Number.isFinite(m) && chain.length > 1 && responds(chain[1], "mode")) {
        m = Number(safeCall(chain[1], "mode"));
      }
      if (Number.isFinite(m)) {
        out.expanded = m === 1;
        out.definitive = true;
        out.settled = true;
        return out;
      }
    }
    if (win && !out.inCC) out.settled = true;
    return out;
  }

  function syncBarsUnderView(root, depth) {
    if (!root || depth > 4) return;
    if (getClassName(root) === "STUIStatusBar") {
      syncBar(root, false, false, "cc_sub");
      return;
    }
    if (responds(root, "statusBar")) {
      const sb = safeCall(root, "statusBar");
      if (sb && getClassName(sb) === "STUIStatusBar") {
        syncBar(sb, false, false, "cc_sub");
        return;
      }
    }
    const subs = safeCall(root, "subviews");
    if (!subs || !subs.length) return;
    for (let i = 0; i < subs.length; i++) {
      syncBarsUnderView(subs[i], depth + 1);
    }
  }

  function walkHost(view, host, rec, hostOffsetX, leftEdgeX, rightEdgeX, ctx, depth) {
    if (!view || depth > MAX_WALK_DEPTH) return;
    const subs = safeCall(view, "subviews");
    if (!subs || !subs.length) return;

    for (let i = 0; i < subs.length; i++) {
      const sub = subs[i];
      if (!sub) continue;
      if (safeCall(sub, "tag") === DUO_TAG || equalObj(sub, rec.container)) continue;

      const cn = getClassName(sub);
      const frame = safeCall(sub, "frame");
      let r = null;
      if (frame && frame.length === 4) {
        const conv = safeCall(view, "convertRect:toView:", frame, host);
        r = conv && conv.length === 4 ? conv : frame;
      }
      const refMidX = r ? hostOffsetX + r[0] + r[2] / 2.0 : -1;
      const rightRegion = !!(r && refMidX > rightEdgeX);
      const leftRegion = !!(r && refMidX >= 0 && refMidX < leftEdgeX);

      if (leftRegion && isKnownGlyphClass(cn) && (cn.indexOf("Cellular") >= 0 || cn.indexOf("Signal") >= 0)) {
        const isHid = !!safeCall(sub, "isHidden");
        const alpha = Number(safeCall(sub, "alpha"));
        if (!isHid && (!Number.isFinite(alpha) || alpha > 0.02)) ctx.hasLeftSignal = true;
      }

      if (cn.indexOf("SignalView") >= 0) {
        const sc = readSignalColor(sub, cn);
        if (sc) ctx.sigColor = sc;
      }

      if (cn.indexOf("StringView") >= 0) {
        const tc = responds(sub, "textColor") ? safeCall(sub, "textColor") : null;
        if (tc) {
          if (rightRegion) ctx.rightLblColor = tc;
          else if (!ctx.anyLblColor) ctx.anyLblColor = tc;
        }
        if (leftRegion && !ctx.clockRect && r && r[3] > 1.0 && responds(sub, "text")) {
          const txt = safeCall(sub, "text");
          if (typeof txt === "string" && CLOCK_TEXT_RE.test(txt.trim())) ctx.clockRect = r;
        }
        if (rightRegion && !ctx.stockCellText && responds(sub, "text")) {
          const txt = safeCall(sub, "text");
          if (typeof txt === "string") {
            const trimmed = txt.trim();
            if (CELL_TEXT_RE.test(trimmed)) {
              ctx.stockCellText = trimmed.toUpperCase();
              ctx.cellLabelView = sub;
            }
          }
        }
      }

      const childSubs = safeCall(sub, "subviews");
      const isLeaf = !childSubs || childSubs.length === 0;
      const known = isKnownGlyphClass(cn);
      // Strictly right-half only: prevents left-side Control Center dual-SIM rows from being hidden or pulling cluster center left.
      const match = rightRegion && (known || (isLeaf && hasStatusPrefix(cn) && r && r[2] > 1.0));

      if (match) {
        const mine = containsObj(rec.hiddenViews, sub);
        if (active) {
          const isHid = !!safeCall(sub, "isHidden");
          const alpha = Number(safeCall(sub, "alpha"));
          const hasRealBox = !!(r && r[2] > 1.0 && r[3] > 1.0);
          const wasVisible =
            (!isHid && (!Number.isFinite(alpha) || alpha > 0.02)) ||
            mine ||
            (rec.hadOrphan && known && hasRealBox);
          if (wasVisible && r) {
            ctx.anyVisible = true;
            ctx.cluster = unionRect(ctx.cluster, r);
            if (cn.indexOf("BatteryView") >= 0 && r[3] > 1.0) {
              if (!ctx.battRect || r[3] < ctx.battRect[3]) {
                ctx.battRect = r;
                ctx.battView = sub;
              }
            }
            const parentRegion = safeCall(sub, "superview");
            if (parentRegion && !containsObj(ctx.regionViews, parentRegion)) {
              ctx.regionViews.push(parentRegion);
            }
            if (!mine) {
              rec.hiddenViews.push(sub);
              registerGone(sub, "setHidden:", 0);
            }
          }
        }
      }

      if (!isLeaf) walkHost(sub, host, rec, hostOffsetX, leftEdgeX, rightEdgeX, ctx, depth + 1);
    }
  }

  // ---------------- Exclusive Visibility State Machine ----------------
  // Invariant: NEVER (nativeHidden && ringHidden) and NEVER (!nativeHidden && !ringHidden)
  // for any bar with a container and cached native glyphs.
  // Architecture:
  //   - Non-CC bars (SBStatusBarWindow / Home / Lock / Switcher) AND CC compact bar (C) stay showRing=1
  //     with the exact same screen-absolute anchor, so pull-down and dismissal never flash native icons.
  //   - ONLY CC expanded bar (E) (rec.expanded === true) is skipped natively in expand mode,
  //     letting iOS's native 120Hz CC transition morph cleanly between (C) ring and (E) native dual-SIM.
  function computeShowRing(rec) {
    if (!active || !rec || !rec.container) return false;
    if (rec.expanded && cfg.ccBehavior === "expand") return false;
    if (!rec.hasContent) return false;
    return true;
  }

  function barWindowPriority(rec) {
    if (!rec || !rec.bar) return 99;
    if (rec.expanded) return 50;
    const win = safeCall(rec.bar, "window");
    if (!win) return 20;
    rec.windowless = 0;
    rec.lastSeenSeq = ++recordSeq;
    const cn = getClassName(win);
    if (cn.indexOf("StatusBarWindow") >= 0) return 0; // SBStatusBarWindow / UIStatusBarWindow (bar=1) highest priority
    if (cn.indexOf("HomeScreenWindow") >= 0) return 1;
    if (cn.indexOf("CoverSheetWindow") >= 0) return 2;
    if (cn.indexOf("MainSwitcherWindow") >= 0) return 3;
    if (isCCClassName(cn)) return 5;
    return 4;
  }

  function getOrderedRecords(liveOnly) {
    const tagged = [];
    for (let i = 0; i < barRecords.length; i++) {
      const rec = barRecords[i];
      const prio = barWindowPriority(rec);
      if (liveOnly && prio >= 20) continue;
      tagged.push({ rec, prio });
    }
    tagged.sort((a, b) => (a.prio !== b.prio ? a.prio - b.prio : a.rec.id - b.rec.id));
    const out = [];
    for (let i = 0; i < tagged.length; i++) out.push(tagged[i].rec);
    return out;
  }

  function hasAnyLiveExpandedBar() {
    for (let i = 0; i < barRecords.length; i++) {
      const r = barRecords[i];
      if (r && r.expanded && safeCall(r.bar, "window")) return true;
    }
    return false;
  }

  function isCCExpandedBarLive() {
    if (cfg.ccBehavior !== "expand" || ccDismissing) return false;
    for (let i = 0; i < barRecords.length; i++) {
      const r = barRecords[i];
      if (!r || !r.expanded) continue;
      const w = safeCall(r.bar, "window");
      if (!w || !isCCClassName(getClassName(w)) || safeCall(w, "isHidden") || safeCall(r.bar, "isHidden")) continue;
      return true;
    }
    return false;
  }

  function shouldSuppressCCCompactRing(rec) {
    return !!(rec && (rec.isCCBar || rec.inCC) && !rec.expanded && isCCExpandedBarLive());
  }

  function syncCCCompactForExpandedState(reason) {
    for (let i = 0; i < barRecords.length; i++) {
      const r = barRecords[i];
      if (!r || !(r.isCCBar || r.inCC) || r.expanded || !r.container) continue;
      applyVisibility(r, computeShowRing(r), reason || "cc_expanded_sync");
    }
  }

  function applyVisibility(rec, showRing, reason) {
    if (!rec) return;
    // Hard guard: NEVER take over Control Center's expanded status bar (isCCBar=true(E)) in expand mode.
    const wantRing = rec.expanded && cfg.ccBehavior === "expand" ? false : !!showRing;
    // When CC is fully expanded ((E) bar is live & visible), hide (C) compact ring so it NEVER overlaps the power button.
    const suppressCCCompact = wantRing && shouldSuppressCCCompactRing(rec);
    if (rec.container) {
      const wantContainerHidden = !wantRing || suppressCCCompact;
      if (!!safeCall(rec.container, "isHidden") !== wantContainerHidden) {
        safeCall(rec.container, "setHidden:", wantContainerHidden);
      }
    }
    for (let i = 0; i < rec.hiddenViews.length; i++) {
      const v = rec.hiddenViews[i];
      if (!v) continue;
      if (!!safeCall(v, "isHidden") !== wantRing) {
        safeCall(v, "setHidden:", wantRing);
      }
    }
    const effectiveShown = wantRing && !suppressCCCompact;
    if (rec.lastShown !== effectiveShown) {
      rec.lastShown = effectiveShown;
      try {
        log(
          LOG_PREFIX +
            "vis | " +
            (reason || "sync") +
            " | bar=" +
            rec.id +
            " | showRing=" +
            (effectiveShown ? 1 : 0)
        );
      } catch (_) {}
    }
  }

  function applyVisibilityAll(reason, liveOnly) {
    const ordered = getOrderedRecords(!!liveOnly);
    for (let i = 0; i < ordered.length; i++) {
      const rec = ordered[i];
      applyVisibility(rec, computeShowRing(rec), reason);
    }
    return ordered;
  }

  function inspectNativeHidden(rec) {
    const n = rec.hiddenViews ? rec.hiddenViews.length : 0;
    if (n === 0) return "false(0)";
    let hidCount = 0;
    for (let i = 0; i < n; i++) {
      if (safeCall(rec.hiddenViews[i], "isHidden")) hidCount++;
    }
    if (hidCount === n) return "true(" + n + ")";
    if (hidCount === 0) return "false(" + n + ")";
    return hidCount + "/" + n;
  }

  function logBarAudit(rec, reason, force) {
    if (!rec) return;
    const win = safeCall(rec.bar, "window");
    const winCn = win ? getClassName(win) : "nil";
    if (winCn !== "nil" && isLockClassName(winCn)) rec.isLock = true;
    const ccTag = rec.isCCBar || rec.inCC ? (rec.expanded ? "true(E)" : "true(C)") : rec.expanded ? "true(E)" : "false";
    const natHid = inspectNativeHidden(rec);
    const ringHid = !rec.container ? "noContainer" : String(!!safeCall(rec.container, "isHidden"));
    const barVis =
      win && !safeCall(win, "isHidden") && !safeCall(rec.bar, "isHidden")
        ? Number(safeCall(rec.bar, "alpha")) > 0.01 && Number(safeCall(win, "alpha")) > 0.01
          ? 1
          : 0
        : 0;
    const sig = [rec.isLock ? 1 : 0, ccTag, natHid, ringHid, winCn, barVis].join("|");
    if (!force && rec.lastAuditSig === sig) return;
    rec.lastAuditSig = sig;
    try {
      log(
        LOG_PREFIX +
          "bar=" +
          rec.id +
          " | isLockScreen=" +
          !!rec.isLock +
          " | isCCBar=" +
          ccTag +
          " | nativeHidden=" +
          natHid +
          " | ringHidden=" +
          ringHid +
          " | win=" +
          winCn +
          " | reason=" +
          (reason || "sync") +
          " | vis=" +
          barVis
      );
    } catch (_) {}
  }

  function logAllBarsAudit(reason, force) {
    for (let i = 0; i < barRecords.length; i++) {
      logBarAudit(barRecords[i], reason, !!force);
    }
  }

  function pruneDetachedRecords(fromTimer) {
    const kept = [];
    const detachedNonCC = [];
    for (let i = 0; i < barRecords.length; i++) {
      const rec = barRecords[i];
      const hasWin = !!safeCall(rec.bar, "window");
      const hasSuper = !!safeCall(rec.bar, "superview");
      if (rec.isCCBar || rec.inCC) {
        if (!hasWin && !hasSuper) {
          // CC bars are never taken over and iOS recreates them each open; drop detached refs immediately.
          continue;
        }
        rec.windowless = 0;
        kept.push(rec);
        continue;
      }
      if (hasWin) {
        rec.windowless = 0;
        rec.lastSeenSeq = ++recordSeq;
        kept.push(rec);
        continue;
      }
      if (!hasSuper && fromTimer) rec.windowless++;
      // CRITICAL: NEVER write showRing=0 / restoreBarViews when dropping win=nil non-CC records;
      // drop the JS reference only so UIKit keeps the ring armed if the bar reattaches later.
      if (!hasSuper && rec.windowless >= DETACHED_NON_CC_TICKS) {
        continue;
      }
      detachedNonCC.push(rec);
    }
    if (detachedNonCC.length > MAX_DETACHED_NON_CC) {
      detachedNonCC.sort((a, b) => b.lastSeenSeq - a.lastSeenSeq);
      detachedNonCC.length = MAX_DETACHED_NON_CC;
    }
    barRecords = kept.concat(detachedNonCC);
  }

  function restoreBarViews(rec, reason) {
    if (!rec) return;
    rec.hasContent = false;
    applyVisibility(rec, false, reason || "restore");
    rec.hiddenViews = [];
    rec.regionViews = [];
    rec.lastRegionSubSum = -1;
  }

  function getScreenWidth() {
    const UIScreen = safeClass("UIScreen");
    if (UIScreen && responds(UIScreen, "mainScreen")) {
      const scr = safeCall(UIScreen, "mainScreen");
      const sb = scr ? safeCall(scr, "bounds") : null;
      if (sb && sb[2] > 0) return sb[2];
    }
    return typeof device !== "undefined" && device.width > 0 ? device.width : 402;
  }

  function getScreenScale() {
    const UIScreen = safeClass("UIScreen");
    if (UIScreen && responds(UIScreen, "mainScreen")) {
      const scr = safeCall(UIScreen, "mainScreen");
      if (scr && responds(scr, "scale")) {
        const sc = Number(safeCall(scr, "scale"));
        if (Number.isFinite(sc) && sc >= 1.0) return sc;
      }
    }
    return 3.0;
  }

  function snapPx(v, scale) {
    return Math.round(v * scale) / scale;
  }

  function findRecordForBar(bar) {
    for (let i = 0; i < barRecords.length; i++) {
      if (equalObj(barRecords[i].bar, bar)) return barRecords[i];
    }
    return null;
  }

  function findRecordByHost(host, skipRec) {
    if (!host) return null;
    for (let i = 0; i < barRecords.length; i++) {
      const r = barRecords[i];
      if (r !== skipRec && r.host && equalObj(r.host, host)) return r;
    }
    return null;
  }

  function getOrCreateRecord(bar) {
    const existing = findRecordForBar(bar);
    if (existing) {
      existing.lastSeenSeq = ++recordSeq;
      return existing;
    }
    const rec = {
      id: nextBarId++,
      bar,
      host: null,
      container: null,
      layers: null,
      labels: null,
      hiddenViews: [],
      regionViews: [],
      cellLabelView: null,
      battView: null,
      lastRenderKey: "",
      lastFrameKey: "",
      lastSize: 0,
      lastBaseY: 0,
      lastBattCenterX: 0,
      lastSubCount: -1,
      lastRegionSubSum: -1,
      styleColor: null,
      cachedStyleTextColor: null,
      dismissInheritedColor: null,
      lastRenderedTint: null,
      positionedInWin: false,
      lastPosLogSig: "",
      classified: false,
      roleFinal: false,
      inCC: false,
      isCCBar: false,
      expanded: false,
      isLock: false,
      hadOrphan: false,
      hasContent: false,
      lastShown: null,
      lastAuditSig: "",
      lastSeenSeq: ++recordSeq,
      windowless: 0,
      inLayout: false,
    };
    barRecords.push(rec);
    return rec;
  }

  function readCachedCellText(rec) {
    if (!rec.cellLabelView || !responds(rec.cellLabelView, "text")) return "";
    const txt = safeCall(rec.cellLabelView, "text");
    if (typeof txt !== "string") return "";
    const trimmed = txt.trim();
    return CELL_TEXT_RE.test(trimmed) ? trimmed.toUpperCase() : "";
  }

  function sumRegionSubviews(regionViews) {
    if (!regionViews || !regionViews.length) return 0;
    let sum = 0;
    for (let i = 0; i < regionViews.length; i++) {
      const subs = safeCall(regionViews[i], "subviews");
      sum += subs ? subs.length : 0;
    }
    return sum;
  }

  function getStaticIslandRight(screenW, win) {
    let safeTop = 0;
    if (win && responds(win, "safeAreaInsets")) {
      const ins = safeCall(win, "safeAreaInsets");
      if (ins && ins.length >= 1 && Number.isFinite(Number(ins[0]))) safeTop = Number(ins[0]);
    }
    let islandW = 126.0; // Default Dynamic Island pill width (14 Pro / 15 / 16 / 17 series)
    if (safeTop > 30 && safeTop < 47) {
      islandW = 209.0; // Wide notch (iPhone X / XS / 11 / 12)
    } else if (safeTop >= 47 && safeTop < 54) {
      islandW = 162.0; // Narrow notch (iPhone 13 / 14)
    }
    return screenW / 2.0 + islandW / 2.0;
  }

  function getLiveIslandRight(screenW, fallbackRight) {
    const classNames = ["SBSystemApertureContainerView", "_SBSystemApertureContainerView", "SBSystemApertureView"];
    for (let c = 0; c < classNames.length; c++) {
      let list = null;
      try {
        list = views(classNames[c]) || null;
      } catch (_) {
        list = null;
      }
      if (!list || !list.length) continue;
      for (let i = 0; i < list.length; i++) {
        const v = list[i];
        if (!v || safeCall(v, "isHidden")) continue;
        const alpha = Number(safeCall(v, "alpha"));
        if (Number.isFinite(alpha) && alpha <= 0.02) continue;
        const b = safeCall(v, "bounds");
        if (!b || b.length < 4 || b[2] <= 40 || b[2] >= screenW - 20) continue;
        const w = safeCall(v, "window");
        if (!w) continue;
        const conv = safeCall(v, "convertRect:toView:", b, w);
        if (conv && conv.length === 4 && Number.isFinite(conv[0]) && Number.isFinite(conv[2])) {
          const right = conv[0] + conv[2];
          if (right > screenW * 0.52 && right < screenW - 12) return right;
        }
      }
    }
    return fallbackRight;
  }

  function computeTargetScreenX(screenW, win, sz, pxScale) {
    const staticRight = getStaticIslandRight(screenW, win);
    const islandRight = cfg.lockHorizontalX ? staticRight : getLiveIslandRight(screenW, staticRight);
    const rawX =
      cfg.alignMode === "next_to_island"
        ? islandRight + cfg.islandGap + sz / 2.0
        : (islandRight + screenW) / 2.0;
    return snapPx(rawX + cfg.offsetX, pxScale);
  }

  // Transform-immune layout origin X relative to window (ignores live CC/NC pull-down CGAffineTransform
  // and Display Zoom / window scale quirks that corrupt convertPoint:fromView:(nil)).
  function computeUntransformedOffsetX(view, win, screenW) {
    let ox = 0;
    let cur = view;
    for (let d = 0; d < 12 && cur; d++) {
      if (win && equalObj(cur, win)) break;
      const sv = safeCall(cur, "superview");
      if (!win && !sv) break;
      let stepX = 0;
      const b = responds(cur, "bounds") ? safeCall(cur, "bounds") : null;
      if (responds(cur, "center") && b && b.length >= 4 && Number.isFinite(b[2])) {
        const c = safeCall(cur, "center");
        if (c && c.length >= 2 && Number.isFinite(c[0])) {
          let anchorX = 0.5;
          if (responds(cur, "layer")) {
            const ly = safeCall(cur, "layer");
            if (ly && responds(ly, "anchorPoint")) {
              const ap = safeCall(ly, "anchorPoint");
              if (ap && ap.length >= 2 && Number.isFinite(ap[0])) anchorX = ap[0];
            }
          }
          stepX = c[0] - b[2] * anchorX;
        }
      } else {
        const f = safeCall(cur, "frame");
        if (f && f.length >= 4 && Number.isFinite(f[0])) stepX = f[0];
      }
      ox += stepX;
      if (!win && sv) {
        const sb = safeCall(sv, "bounds");
        if (sb && sb[2] >= screenW - 2) break;
      }
      cur = sv;
    }
    return ox;
  }

  function computeLocalCenterX(host, win, screenW, screenCX) {
    const hostOffsetX = computeUntransformedOffsetX(host, win, screenW);
    const hb = responds(host, "bounds") ? safeCall(host, "bounds") : null;
    const boundsOriginX = hb && hb.length >= 4 && Number.isFinite(hb[0]) ? hb[0] : 0;
    return { cx: screenCX - hostOffsetX + boundsOriginX, hostOffsetX };
  }

  // Unified zero-tree-walk repositioning whenever bar.window != nil:
  // - X: transform-immune layout offset from window -> ringContainer.superview (exact screen X without
  //   inverting transient CC/NC pull-down transforms or window scale).
  // - Y: strictly locked in local bar coordinates to left clock label's center.y + offsetY (never floats up).
  function repositionContainerInWindow(rec, win, reason) {
    if (!rec || !win || !rec.container || !(rec.lastSize > 0)) return false;
    const sv = safeCall(rec.container, "superview") || rec.host;
    if (!sv) return false;

    const screenW = getScreenWidth();
    const pxScale = getScreenScale();
    const sz = rec.lastSize;
    const svBounds = safeCall(sv, "bounds");
    const hostH = svBounds && svBounds[3] > 0 ? svBounds[3] : 54;
    const targetScreenX = computeTargetScreenX(screenW, win, sz, pxScale);
    if (rec.battView) {
      const bsv = safeCall(rec.battView, "superview");
      if (bsv) {
        const bf = safeCall(rec.battView, "frame");
        if (bf && bf.length === 4 && bf[2] > 1.0) {
          const br = safeCall(bsv, "convertRect:toView:", bf, sv);
          const rect = br && br.length === 4 && Number.isFinite(br[0]) && Number.isFinite(br[2]) ? br : bf;
          rec.lastBattCenterX = rect[0] + rect[2] / 2.0;
        }
      }
    }
    const isCCCompact = !!(rec.isCCBar && !rec.expanded);
    let localX;
    let hostOffsetX = 0;
    if (isCCCompact && rec.lastBattCenterX > 0 && lastKnownBattAnchorDeltaX !== null) {
      // Bypass targetScreenX - hostOffsetX completely: anchor directly to CC(C)'s own native battery center + delta.
      localX = rec.lastBattCenterX + lastKnownBattAnchorDeltaX;
      hostOffsetX = targetScreenX - localX;
    } else {
      const loc = computeLocalCenterX(sv, win, screenW, targetScreenX);
      localX = loc.cx;
      hostOffsetX = loc.hostOffsetX;
      if (!rec.isCCBar && !rec.inCC && rec.lastBattCenterX > 0 && Number.isFinite(localX)) {
        lastKnownBattAnchorDeltaX = localX - rec.lastBattCenterX;
      }
    }
    const localY =
      (rec.lastBaseY > 0 ? rec.lastBaseY : lastKnownClockCenterY > 0 ? lastKnownClockCenterY : hostH / 2.0) +
      cfg.offsetY;

    const fx = snapPx(localX - sz / 2.0, pxScale);
    const fy = snapPx(localY - sz / 2.0, pxScale);
    const fk = fx.toFixed(3) + "," + fy.toFixed(3) + "," + sz;
    const curFrame = safeCall(rec.container, "frame");
    const moved =
      !rec.positionedInWin ||
      rec.lastFrameKey !== fk ||
      !curFrame ||
      Math.abs(curFrame[0] - fx) > 0.25 ||
      Math.abs(curFrame[1] - fy) > 0.25 ||
      Math.abs(curFrame[2] - sz) > 0.25;

    if (moved) {
      rec.lastFrameKey = fk;
      safeCall(rec.container, "setFrame:", [fx, fy, sz, sz]);
      safeCall(sv, "bringSubviewToFront:", rec.container);
    }
    rec.positionedInWin = true;

    const barBounds = safeCall(rec.bar, "bounds");
    const barW = barBounds && barBounds.length >= 4 ? Number(barBounds[2]).toFixed(1) : "?";
    const svFrame = safeCall(sv, "frame");
    const svX = svFrame && svFrame.length >= 4 ? Number(svFrame[0]).toFixed(1) : "?";
    const winCn = getClassName(win);
    const posSig = [winCn, barW, svX, hostOffsetX.toFixed(1), targetScreenX.toFixed(1), localX.toFixed(1)].join("|");
    if (rec.lastPosLogSig !== posSig) {
      rec.lastPosLogSig = posSig;
      try {
        log(
          LOG_PREFIX +
            "pos | bar=" +
            rec.id +
            " | win=" +
            winCn +
            " | bar.bounds.width=" +
            barW +
            " | superview.frame.x=" +
            svX +
            " | hostOffsetX=" +
            hostOffsetX.toFixed(2) +
            " | targetScreenX=" +
            targetScreenX.toFixed(2) +
            " | localX=" +
            localX.toFixed(2) +
            " | localY=" +
            localY.toFixed(2) +
            " | reason=" +
            (reason || "reposition")
        );
      } catch (_) {}
    }
    return moved;
  }

  function syncBar(bar, fromTimer, forceFullScan, reason) {
    if (!bar) return;
    let rec = getOrCreateRecord(bar);
    if (rec.inLayout) return;
    rec.inLayout = true;

    try {
      if (!active) {
        restoreBarViews(rec, "inactive");
        return;
      }

      const liveWin = safeCall(bar, "window");
      if (liveWin) {
        const liveWinCn = getClassName(liveWin);
        if (isCCClassName(liveWinCn)) {
          if (!rec.inCC) rec.classified = false;
          rec.inCC = true;
          rec.isCCBar = true;
        } else if (rec.isCCBar || rec.inCC) {
          // Pooled STUIStatusBar moved from SBControlCenterWindow back into a non-CC window: clear CC latch!
          rec.inCC = false;
          rec.isCCBar = false;
          rec.expanded = false;
          rec.classified = false;
          rec.roleFinal = false;
          rec.dismissInheritedColor = null;
        }
        if (isLockClassName(liveWinCn)) rec.isLock = true;
      } else {
        rec.positionedInWin = false;
      }

      if (!rec.classified) {
        const role = classifyBar(bar);
        rec.inCC = !!(rec.inCC || role.inCC);
        rec.isCCBar = rec.inCC;
        rec.expanded = role.expanded;
        rec.isLock = !!(rec.isLock || role.isLock);
        rec.roleFinal = role.definitive;
        rec.classified = role.definitive || role.settled;
      }

      // Only skip Control Center's EXPANDED status bar (isCCBar=true(E)) in expand mode.
      // When (E) is live & visible, suppress (C) compact ring so it NEVER overlaps the power button.
      if (rec.expanded && cfg.ccBehavior === "expand") {
        if (ccDismissing && !hasAnyLiveExpandedBar()) ccDismissing = false;
        restoreBarViews(rec, "cc_expanded_bar");
        if (rec.container) {
          safeCall(rec.container, "removeFromSuperview");
          rec.container = null;
        }
        syncCCCompactForExpandedState("cc_expanded_bar");
        logBarAudit(rec, reason || "cc_expanded_bar", false);
        return;
      }

      // Fast path: skip view-tree walk ONLY when cached glyphs, host subviews, AND trailing region subviews are all intact.
      if (!forceFullScan && rec.container && rec.host && rec.hiddenViews.length > 0 && rec.lastFrameKey && rec.lastSize > 0) {
        const hostSubs = safeCall(rec.host, "subviews");
        const curSubCount = hostSubs ? hostSubs.length : -1;
        let intact =
          curSubCount === rec.lastSubCount &&
          !!safeCall(rec.container, "superview") &&
          rec.regionViews.length > 0 &&
          sumRegionSubviews(rec.regionViews) === rec.lastRegionSubSum;
        if (intact) {
          for (let i = 0; i < rec.hiddenViews.length; i++) {
            if (!safeCall(rec.hiddenViews[i], "superview")) {
              intact = false;
              break;
            }
          }
        }
        if (intact) {
          const hasWindow = !!liveWin;
          const hasSuper = !!safeCall(bar, "superview");
          if (!hasWindow && !hasSuper) {
            if (fromTimer) rec.windowless++;
          } else {
            rec.windowless = 0;
          }
          if (hasWindow) {
            repositionContainerInWindow(rec, liveWin, reason || "fast_sync");
          } else {
            rec.positionedInWin = false;
          }
          const wantRing = computeShowRing(rec);
          const tagReason = reason || (hasWindow ? "fast_sync" : "fast_pool");
          if (wantRing) {
            const state = readStatusData(bar, readCachedCellText(rec));
            const tint = resolveTint(bar, null, null, null, rec);
            renderWidget(rec, state, tint, rec.lastSize);
          }
          applyVisibility(rec, wantRing, tagReason);
          logBarAudit(rec, tagReason, false);
          return;
        }
      }

      const host = (responds(bar, "foregroundView") ? safeCall(bar, "foregroundView") : null) || bar;
      if (!rec.host) {
        const dupOwner = findRecordByHost(host, rec);
        if (dupOwner && !dupOwner.inLayout) {
          const idx = barRecords.indexOf(rec);
          if (idx >= 0) barRecords.splice(idx, 1);
          rec.inLayout = false;
          dupOwner.bar = bar;
          if (rec.styleColor) dupOwner.styleColor = rec.styleColor;
          rec = dupOwner;
          rec.inLayout = true;
        }
      }
      if (!rec.container || !equalObj(rec.host, host)) {
        if (rec.container) {
          safeCall(rec.container, "removeFromSuperview");
          rec.hiddenViews = [];
          rec.regionViews = [];
        }
        const w = createWidget(host);
        rec.host = host;
        rec.container = w.container;
        rec.layers = w.layers;
        rec.labels = w.labels;
        rec.hadOrphan = !!(rec.hadOrphan || w.hadOrphan);
        rec.lastRenderKey = "";
        rec.lastFrameKey = "";
        rec.lastSize = 0;
        rec.lastBaseY = 0;
        rec.positionedInWin = false;
        rec.lastSubCount = -1;
        rec.lastRegionSubSum = -1;
      } else if (!equalObj(safeCall(rec.container, "superview"), host)) {
        safeCall(host, "addSubview:", rec.container);
      }

      // Universal multi-device screen-absolute X coordinate conversion (Dynamic Island / Notch anchor + convertPoint:fromView:(nil)).
      const screenW = getScreenWidth();
      const pxScale = getScreenScale();
      const sz = Math.round(clamp(BASE_RING_SIZE * cfg.scale, 12.0, 64.0));
      const bounds = safeCall(host, "bounds");
      const hostW = bounds && bounds[2] > 0 ? bounds[2] : screenW;
      const hostH = bounds && bounds[3] > 0 ? bounds[3] : 54;
      const win = liveWin;
      const screenCX = computeTargetScreenX(screenW, win, sz, pxScale);
      const loc = computeLocalCenterX(host, win, screenW, screenCX, hostW, hostH);
      const hostOffsetX = loc.hostOffsetX;
      const rightEdgeX = screenW * RIGHT_REGION_RATIO;
      const leftEdgeX = screenW * LEFT_REGION_RATIO;

      const ctx = {
        anyVisible: false,
        hasLeftSignal: false,
        cluster: null,
        battRect: null,
        battView: null,
        clockRect: null,
        sigColor: null,
        rightLblColor: null,
        anyLblColor: null,
        stockCellText: "",
        cellLabelView: null,
        regionViews: [],
      };
      walkHost(host, host, rec, hostOffsetX, leftEdgeX, rightEdgeX, ctx, 0);
      if (ctx.anyVisible) rec.hadOrphan = false;
      rec.cellLabelView = ctx.cellLabelView;
      rec.battView = ctx.battView;
      rec.regionViews = ctx.regionViews;
      const postSubs = safeCall(host, "subviews");
      rec.lastSubCount = postSubs ? postSubs.length : -1;
      rec.lastRegionSubSum = sumRegionSubviews(rec.regionViews);

      // Fallback when the structure is unknown (renamed classes): an expanded bar carries signal on the left.
      if (!rec.roleFinal && !rec.expanded && ctx.hasLeftSignal && ctx.battRect) {
        rec.expanded = true;
        rec.classified = true;
        if (cfg.ccBehavior === "expand") {
          restoreBarViews(rec, "cc_expanded_fallback");
          if (rec.container) {
            safeCall(rec.container, "removeFromSuperview");
            rec.container = null;
          }
          logBarAudit(rec, "cc_expanded_fallback", false);
          return;
        }
      }

      const hasWindow = !!win;
      const hasSuper = !!safeCall(bar, "superview");
      if (!ctx.anyVisible) {
        // Never hide or tear down an already-active live non-CC ring during a transient CC handoff frame.
        if (hasWindow && !rec.isCCBar && !rec.inCC && rec.lastShown === true && rec.container && !!safeCall(rec.container, "superview")) {
          applyVisibility(rec, true, "handoff_keep_ring");
          logBarAudit(rec, "handoff_keep_ring", false);
          return;
        }
        rec.hasContent = false;
        applyVisibility(rec, false, "no_glyphs");
        if (fromTimer) rec.windowless = hasWindow || hasSuper ? 0 : rec.windowless + 1;
        logBarAudit(rec, "no_glyphs", false);
        return;
      }

      // Keep ring armed even when win=nil (scene transitions / SBStatusBarReusePool) so Home/Lock/Switcher never lose showRing=1.
      rec.hasContent = true;
      if (!hasWindow && !hasSuper) {
        if (fromTimer) rec.windowless++;
      } else {
        rec.windowless = 0;
      }

      const state = readStatusData(bar, ctx.stockCellText);
      const tint = resolveTint(bar, ctx.sigColor, ctx.rightLblColor, ctx.anyLblColor, rec);

      // Align vertical Y to current bar's own battery vertical center first (avoids CC(C) floating up from Home clock Y).
      if (ctx.clockRect) {
        lastKnownClockCenterY = ctx.clockRect[1] + ctx.clockRect[3] / 2.0;
      }
      if (ctx.battRect) {
        rec.lastBattCenterX = ctx.battRect[0] + ctx.battRect[2] / 2.0;
      }
      const baseY = ctx.battRect
        ? ctx.battRect[1] + ctx.battRect[3] / 2.0
        : ctx.clockRect
          ? ctx.clockRect[1] + ctx.clockRect[3] / 2.0
          : lastKnownClockCenterY > 0
            ? lastKnownClockCenterY
            : hostH / 2.0;
      rec.lastBaseY = baseY;
      if (rec.lastSize !== sz) rec.lastRenderKey = "";
      rec.lastSize = sz;

      if (hasWindow) {
        repositionContainerInWindow(rec, win, reason || "full_sync");
      } else {
        rec.positionedInWin = false;
        const cy = baseY + cfg.offsetY;
        const isCCCompact = !!(rec.isCCBar && !rec.expanded);
        let preLocalX = loc.cx;
        if (isCCCompact && rec.lastBattCenterX > 0 && lastKnownBattAnchorDeltaX !== null) {
          preLocalX = rec.lastBattCenterX + lastKnownBattAnchorDeltaX;
        } else if (!rec.isCCBar && !rec.inCC && rec.lastBattCenterX > 0 && Number.isFinite(preLocalX)) {
          lastKnownBattAnchorDeltaX = preLocalX - rec.lastBattCenterX;
        }
        const fx = snapPx(preLocalX - sz / 2.0, pxScale);
        const fy = snapPx(cy - sz / 2.0, pxScale);
        const frameKey = fx.toFixed(3) + "," + fy.toFixed(3) + "," + sz;
        if (rec.lastFrameKey !== frameKey) {
          rec.lastFrameKey = frameKey;
          rec.lastRenderKey = "";
          safeCall(rec.container, "setFrame:", [fx, fy, sz, sz]);
          safeCall(host, "bringSubviewToFront:", rec.container);
        }
      }

      renderWidget(rec, state, tint, sz);
      const wantRing = computeShowRing(rec);
      const fullReason = hasWindow ? reason || "full_sync" : "prearm_pool";
      if (wantRing) safeCall(host, "bringSubviewToFront:", rec.container);
      applyVisibility(rec, wantRing, fullReason);
      logBarAudit(rec, fullReason, false);
    } catch (e) {
      logOnce("syncErr", "syncBar failed: " + String(e).slice(0, 180));
    } finally {
      rec.inLayout = false;
    }
  }

  function isTargetHostWindowClass(cn) {
    return (
      cn.indexOf("StatusBarWindow") >= 0 ||
      cn.indexOf("HomeScreenWindow") >= 0 ||
      cn.indexOf("CoverSheetWindow") >= 0 ||
      cn.indexOf("MainSwitcherWindow") >= 0
    );
  }

  function isSkipDiscoverySubtree(cn) {
    return (
      isCCClassName(cn) ||
      cn.indexOf("SBIcon") === 0 ||
      cn.indexOf("SBFolder") === 0 ||
      cn.indexOf("SBDock") === 0 ||
      cn.indexOf("CHUIS") === 0 ||
      cn.indexOf("WGWidget") === 0 ||
      cn.indexOf("PBUIWallpaper") === 0 ||
      cn.indexOf("MTMaterial") === 0
    );
  }

  function collectStatusBarsInTree(root, out, depth, maxDepth) {
    if (!root || depth > maxDepth) return;
    const cn = getClassName(root);
    if (isSkipDiscoverySubtree(cn)) return;
    if (cn === "STUIStatusBar" || (cn.indexOf("STUIStatusBar") === 0 && responds(root, "foregroundView"))) {
      if (!containsObj(out, root)) out.push(root);
      return;
    }
    if (responds(root, "statusBar")) {
      const sb = safeCall(root, "statusBar");
      if (sb) collectStatusBarsInTree(sb, out, depth + 1, maxDepth);
    }
    const subs = safeCall(root, "subviews");
    if (!subs || !subs.length) return;
    for (let i = 0; i < subs.length; i++) {
      collectStatusBarsInTree(subs[i], out, depth + 1, maxDepth);
    }
  }

  function collectAllAppWindows(app) {
    const wins = [];
    const addWinList = (list) => {
      if (!list || !list.length) return;
      for (let i = 0; i < list.length; i++) {
        const w = list[i];
        if (w && !containsObj(wins, w)) wins.push(w);
      }
    };
    try {
      if (app && responds(app, "connectedScenes")) {
        const scenes = safeCall(app, "connectedScenes");
        const arr = scenes && responds(scenes, "allObjects") ? safeCall(scenes, "allObjects") : scenes;
        if (arr && arr.length) {
          for (let i = 0; i < arr.length; i++) {
            const sc = arr[i];
            if (sc && responds(sc, "windows")) addWinList(safeCall(sc, "windows"));
          }
        }
      }
    } catch (_) {}
    try {
      if (app && responds(app, "windows")) addWinList(safeCall(app, "windows"));
    } catch (_) {}
    return wins;
  }

  function discoverStatusBars() {
    const out = [];
    try {
      const direct = views("STUIStatusBar") || [];
      for (let i = 0; i < direct.length; i++) {
        if (direct[i] && !containsObj(out, direct[i])) out.push(direct[i]);
      }
    } catch (_) {}
    try {
      const wrappers = views("STUIStatusBar_Wrapper") || [];
      for (let i = 0; i < wrappers.length; i++) {
        collectStatusBarsInTree(wrappers[i], out, 0, 3);
      }
    } catch (_) {}
    try {
      const modern = views("UIStatusBar_Modern") || [];
      for (let i = 0; i < modern.length; i++) {
        collectStatusBarsInTree(modern[i], out, 0, 4);
      }
    } catch (_) {}
    try {
      const UIApplication = safeClass("UIApplication");
      const app =
        UIApplication && responds(UIApplication, "sharedApplication")
          ? safeCall(UIApplication, "sharedApplication")
          : null;
      if (app) {
        if (responds(app, "statusBar")) collectStatusBarsInTree(safeCall(app, "statusBar"), out, 0, 4);
        if (responds(app, "statusBarWindow")) collectStatusBarsInTree(safeCall(app, "statusBarWindow"), out, 0, 6);
        const wins = collectAllAppWindows(app);
        for (let i = 0; i < wins.length; i++) {
          const w = wins[i];
          const wcn = getClassName(w);
          if (w && !isCCClassName(wcn)) {
            collectStatusBarsInTree(w, out, 0, 10);
          }
        }
      }
    } catch (_) {}
    return out;
  }

  function syncAllBars(fromTimer, discoverWindows, forceFullScan, reason) {
    if (ccDismissing && !hasAnyLiveExpandedBar()) ccDismissing = false;
    if (discoverWindows || barRecords.length === 0) {
      const discovered = discoverStatusBars();
      // Sync live (win != nil) existing records first (SBStatusBarWindow / bar=1 at front), then newly discovered, then detached.
      const ordered = getOrderedRecords(false);
      for (let i = 0; i < ordered.length; i++) {
        syncBar(ordered[i].bar, fromTimer, !!forceFullScan, reason);
      }
      for (let i = 0; i < discovered.length; i++) {
        if (!findRecordForBar(discovered[i])) {
          syncBar(discovered[i], fromTimer, !!forceFullScan, reason);
        }
      }
    } else {
      const ordered = getOrderedRecords(false);
      for (let i = 0; i < ordered.length; i++) syncBar(ordered[i].bar, fromTimer, !!forceFullScan, reason);
    }

    if (fromTimer || reason === "global_flush") {
      pruneDetachedRecords(!!fromTimer);
    }

    const forceAudit =
      reason === "startup" || reason === "global_flush" || reason === "prefs" || reason === "switch_on";
    logAllBarsAudit(reason || "sync_all", forceAudit);
  }

  // ---------------- Lock Screen CC Grabber ----------------
  function hideGrabberView(v) {
    if (!v) return;
    if (!safeCall(v, "isHidden")) safeCall(v, "setHidden:", true);
    if (!containsObj(hiddenGrabbers, v)) {
      hiddenGrabbers.push(v);
      registerGone(v, "setHidden:", 0);
    }
  }

  function restoreGrabbers() {
    for (let i = 0; i < hiddenGrabbers.length; i++) {
      safeCall(hiddenGrabbers[i], "setHidden:", false);
    }
    hiddenGrabbers = [];
  }

  function syncLSGrabber(shouldHide) {
    if (!shouldHide) {
      restoreGrabbers();
      return;
    }
    try {
      const containers = views("CSTeachableMomentsContainerView") || [];
      const props = [
        "controlCenterGrabberContainerView",
        "controlCenterGrabberEffectContainerView",
        "controlCenterGrabberView",
      ];
      for (let i = 0; i < containers.length; i++) {
        const cv = containers[i];
        for (let j = 0; j < props.length; j++) {
          if (responds(cv, props[j])) hideGrabberView(safeCall(cv, props[j]));
        }
      }
      const grabbers = views("CSControlCenterGrabberView") || [];
      for (let i = 0; i < grabbers.length; i++) hideGrabberView(grabbers[i]);
    } catch (e) {
      logOnce("lsGrabber", "grabber sync skipped: " + String(e).slice(0, 120));
    }
  }

  // ---------------- Async Debounced Flush (Generation-Guarded, Zero Main-Thread Blocking) ----------------
  function scheduleFlush(delaySec) {
    const d = delaySec || 0.015;
    if (scheduledFlushGen === stateGen && d >= scheduledFlushDelay) return;
    scheduledFlushGen = stateGen;
    scheduledFlushDelay = d;
    const gen = stateGen;
    after(d, () => {
      if (scheduledFlushGen === gen && scheduledFlushDelay === d) {
        scheduledFlushGen = -1;
        scheduledFlushDelay = 999;
      }
      if (!active) return;

      // If an authoritative state change occurred after this flush was queued, discard this stale
      // callback without draining queues belonging to the newer generation, and enforce visibility.
      if (gen !== stateGen) {
        applyVisibilityAll("stale_flush_guard");
        return;
      }

      if (pendingColors.length === 0 && pendingBars.length === 0 && !pendingFullGlobal) {
        return;
      }
      scheduledFlushGen = -1;
      scheduledFlushDelay = 999;

      const colors = pendingColors;
      const bars = pendingBars;
      const doGlobal = pendingFullGlobal;
      pendingColors = [];
      pendingBars = [];
      pendingFullGlobal = false;

      for (let i = 0; i < colors.length; i++) {
        const item = colors[i];
        if (!item || !item.bar) continue;
        const rec = getOrCreateRecord(item.bar);
        rec.styleColor = item.color;
        syncBar(item.bar, false, false, "fg_color");
      }
      for (let i = 0; i < bars.length; i++) {
        const item = bars[i];
        if (!item || !item.bar) continue;
        if (item.clearStyle) {
          const rec = getOrCreateRecord(item.bar);
          rec.styleColor = null;
        }
        // Always forceFullScan on data_update so dynamically added 6th native subviews are immediately captured & hidden!
        syncBar(item.bar, false, !item.clearStyle, item.clearStyle ? "style_attr" : "data_update");
      }
      if (doGlobal) {
        syncAllBars(false, true, true, "global_flush");
      }
    });
  }

  function scheduleBarSync(bar, clearStyle, urgent) {
    if (pendingBars.length < 24) pendingBars.push({ bar, clearStyle: !!clearStyle });
    scheduleFlush(urgent ? 0.001 : 0.015);
  }

  function scheduleColorSync(bar, color, urgent) {
    if (pendingColors.length < 24) pendingColors.push({ bar, color });
    scheduleFlush(urgent ? 0.001 : 0.015);
  }

  // ---------------- Hooks & Lifecycle ----------------
  cfg = readPrefs();

  // Only 4 low-frequency, event-driven STUIStatusBar hooks — NO layoutSubviews / applyStyleAttributes: / hitTest:,
  // ZERO synchronous syncBar() or repositionContainerInWindow() inside any STUIStatusBar hook so iOS App
  // open/close animations never stall on frame 0; all layout/drawing defers asynchronously via 0.015s debounce.
  const hData = installHook("STUIStatusBar", "_updateWithAggregatedData:", (self, orig) => {
    orig();
    if (!active) return;
    const rec = findRecordForBar(self);
    if (rec && rec.hiddenViews.length > 0) {
      applyVisibility(rec, computeShowRing(rec), "data_inline");
    }
    scheduleBarSync(self, false, false);
  });

  const hStyle = installHook("STUIStatusBar", "_updateStyleAttributes", (self, orig) => {
    orig();
    if (!active) return;
    const rec = findRecordForBar(self);
    if (rec && rec.container) {
      if (!safeCall(self, "window")) rec.positionedInWin = false;
      if (rec.hiddenViews.length > 0) {
        applyVisibility(rec, computeShowRing(rec), "style_inline");
      }
    }
    const isNew = !rec || !rec.container;
    if (isNew || isAdaptiveColorMode()) {
      scheduleBarSync(self, isAdaptiveColorMode(), false);
    }
  });

  const hFg = installHook("STUIStatusBar", "setForegroundColor:", (self, orig, color) => {
    orig();
    if (!active) return;
    const rec = findRecordForBar(self);
    if (rec && rec.container) {
      const win = safeCall(self, "window");
      if (!win) rec.positionedInWin = false;
      if (rec.hiddenViews.length > 0) {
        applyVisibility(rec, computeShowRing(rec), "fg_inline");
      }
      if (color && isAdaptiveColorMode()) {
        if (!rec.isCCBar && !rec.inCC && win && !isCCClassName(getClassName(win)) && isBarAndWindowVisible(self, win)) {
          lastKnownNonCCDark = isColorDark(color);
        }
        scheduleColorSync(self, color, false);
      }
      return;
    }
    if (color && isAdaptiveColorMode()) {
      scheduleColorSync(self, color, false);
    } else {
      scheduleBarSync(self, false, false);
    }
  });

  // One-shot window attachment lifecycle: lightweight flag/visibility update only; all sync/reposition defers asynchronously.
  const hMoveWin = installHook("STUIStatusBar", "didMoveToWindow", (self, orig) => {
    orig();
    if (!active) return;
    const win = safeCall(self, "window");
    const winIsCC = !!(win && isCCClassName(getClassName(win)));
    const rec = findRecordForBar(self);
    if (rec) rec.dismissInheritedColor = null;
    if (winIsCC) {
      // Only clear ccDismissing when a NEW/re-attached expanded (E) bar attaches to CC window (user opened CC again).
      const isExpandedAttach = rec
        ? rec.classified
          ? rec.expanded
          : classifyBar(self).expanded
        : classifyBar(self).expanded;
      if (isExpandedAttach) {
        ccDismissing = false;
        syncCCCompactForExpandedState("cc_expanded_attach");
      }
    } else if (!win && ccDismissing && !hasAnyLiveExpandedBar()) {
      // Clear ccDismissing only once ALL expanded (E) bars in barRecords have detached (win == nil).
      ccDismissing = false;
      syncCCCompactForExpandedState("cc_expanded_detach");
    }
    if (rec && rec.container) {
      if (!rec.roleFinal) rec.classified = false;
      if (win) {
        if (winIsCC) {
          if (!rec.inCC) rec.classified = false;
          rec.inCC = true;
          rec.isCCBar = true;
        } else if (rec.isCCBar || rec.inCC) {
          rec.inCC = false;
          rec.isCCBar = false;
          rec.expanded = false;
          rec.classified = false;
          rec.roleFinal = false;
        }
      } else {
        rec.positionedInWin = false;
      }
      if (rec.hiddenViews.length > 0) {
        applyVisibility(rec, computeShowRing(rec), "move_win_inline");
      }
      scheduleBarSync(self, false, false);
      return;
    }
    if (win && !winIsCC && rec && (rec.isCCBar || rec.inCC)) {
      rec.inCC = false;
      rec.isCCBar = false;
      rec.expanded = false;
      rec.classified = false;
      rec.roleFinal = false;
    }
    scheduleBarSync(self, false, false);
  });

  // Cross-process foreground App status bar style lookup via FBSceneManager.
  // Called ONLY inside SBControlCenterController._willDismiss (never in STUIStatusBar hooks or resolveTint).
  function detectForegroundAppDarkStatusBar() {
    try {
      const FBSceneManager = safeClass("FBSceneManager");
      if (!FBSceneManager || !responds(FBSceneManager, "sharedInstance")) return null;
      const mgr = safeCall(FBSceneManager, "sharedInstance");
      if (!mgr || !responds(mgr, "scenes")) return null;
      const rawScenes = safeCall(mgr, "scenes");
      if (!rawScenes) return null;
      const arr = responds(rawScenes, "allObjects") ? safeCall(rawScenes, "allObjects") : rawScenes;
      if (!arr || !arr.length) return null;

      for (let i = 0; i < arr.length; i++) {
        const scene = arr[i];
        if (!scene) continue;
        const idStr = responds(scene, "identifier") ? String(safeCall(scene, "identifier") || "") : "";
        if (
          !idStr ||
          idStr.indexOf("SpringBoard") >= 0 ||
          idStr.indexOf("ControlCenter") >= 0 ||
          idStr.indexOf("CoverSheet") >= 0 ||
          idStr.indexOf("SystemAperture") >= 0
        ) {
          continue;
        }
        const settings = responds(scene, "settings") ? safeCall(scene, "settings") : null;
        if (!settings || !responds(settings, "isForeground") || !safeCall(settings, "isForeground")) continue;

        const cs = responds(scene, "clientSettings") ? safeCall(scene, "clientSettings") : null;
        if (cs && responds(cs, "statusBarStyle")) {
          const st = Number(safeCall(cs, "statusBarStyle"));
          if (st === 3) return true; // UIStatusBarStyleDarkContent (black text)
          if (st === 1) return false; // UIStatusBarStyleLightContent (white text)
          if (st === 0) {
            let uis = 0;
            if (responds(settings, "userInterfaceStyle")) uis = Number(safeCall(settings, "userInterfaceStyle"));
            if (uis !== 1 && uis !== 2 && responds(cs, "userInterfaceStyle")) {
              uis = Number(safeCall(cs, "userInterfaceStyle"));
            }
            if (uis === 1) return true; // Light interface -> dark/black status bar text
            if (uis === 2) return false; // Dark interface -> light/white status bar text
          }
        }
      }
    } catch (_) {}
    return null;
  }

  // Silent pre-arm before CC(C) exits: quietly re-enforces nativeHidden=true + ringHidden=false on live non-CC
  // bars (SBStatusBarWindow / Home / Lock / Switcher) using cached refs only, reads foreground App status bar
  // dark/light state via FBSceneManager, and immediately refreshes CC(C) compact bar so light-App dismissal never flashes white.
  const hSBCCWillDismiss = installHook("SBControlCenterController", "_willDismiss", (self, orig) => {
    const res = orig();
    if (!active) return res;
    ccDismissing = true;
    const ordered = getOrderedRecords(true);
    let mainTint = null;
    for (let i = 0; i < ordered.length; i++) {
      const rec = ordered[i];
      if (!rec || rec.isCCBar || rec.inCC || rec.expanded || !rec.container) continue;
      const win = safeCall(rec.bar, "window");
      if (!mainTint && win && isBarAndWindowVisible(rec.bar, win)) {
        const barStyle = readBarStyleColor(rec.bar);
        if (barStyle) rec.cachedStyleTextColor = barStyle;
        const barFg = responds(rec.bar, "foregroundColor") ? safeCall(rec.bar, "foregroundColor") : null;
        mainTint = barStyle || barFg || rec.cachedStyleTextColor || rec.styleColor || null;
        if (mainTint) lastKnownNonCCDark = isColorDark(mainTint);
      }
      if (rec.host && !equalObj(safeCall(rec.container, "superview"), rec.host)) {
        safeCall(rec.host, "addSubview:", rec.container);
      }
      if (win) repositionContainerInWindow(rec, win, "sb_cc_will_dismiss_prearm");
      if (rec.host) safeCall(rec.host, "bringSubviewToFront:", rec.container);
      applyVisibility(rec, true, "sb_cc_will_dismiss_prearm");
    }
    const appDark = detectForegroundAppDarkStatusBar();
    if (appDark !== null) {
      lastKnownNonCCDark = appDark;
    }
    try {
      log(LOG_PREFIX + "cc_dismiss_dark | appDark=" + String(appDark) + " | finalDark=" + String(lastKnownNonCCDark));
    } catch (_) {}
    const ccTint = makeWhite(lastKnownNonCCDark ? 0 : 1, 1);
    for (let i = 0; i < ordered.length; i++) {
      const rec = ordered[i];
      if (!rec || !(rec.isCCBar || rec.inCC) || rec.expanded || !rec.container) continue;
      const win = safeCall(rec.bar, "window");
      if (win) repositionContainerInWindow(rec, win, "sb_cc_will_dismiss");
      if (isAdaptiveColorMode() && ccTint) {
        rec.dismissInheritedColor = ccTint;
        const prevDark = rec.lastRenderedTint ? isColorDark(rec.lastRenderedTint) : null;
        if (prevDark !== lastKnownNonCCDark && rec.lastSize > 0) {
          renderWidget(rec, lastKnownState, ccTint, rec.lastSize);
        }
      }
      applyVisibility(rec, computeShowRing(rec), "sb_cc_will_dismiss");
    }
    return res;
  });

  onPrefs(() => {
    cfg = readPrefs();
    stateGen++;
    lastKnownBattAnchorDeltaX = null;
    for (let i = 0; i < barRecords.length; i++) {
      barRecords[i].lastRenderKey = "";
      barRecords[i].lastFrameKey = "";
    }
    syncAllBars(false, true, true, "prefs");
    syncLSGrabber(active && cfg.hideLSGrabber);
  });

  onSwitch((on) => {
    active = !!on;
    stateGen++;
    if (!active) {
      pendingBars = [];
      pendingColors = [];
      pendingFullGlobal = false;
      for (let i = 0; i < barRecords.length; i++) restoreBarViews(barRecords[i], "switch_off");
      restoreGrabbers();
      return;
    }
    cfg = readPrefs();
    for (let i = 0; i < barRecords.length; i++) {
      barRecords[i].lastRenderKey = "";
      barRecords[i].lastFrameKey = "";
    }
    syncAllBars(false, true, true, "switch_on");
    syncLSGrabber(cfg.hideLSGrabber);
  });

  // Initial pass + lightweight 5s refresh (re-discovers active Home/Lock/Switcher windows every 5s; jinsb rests every() while display is off).
  syncAllBars(false, true, true, "startup");
  syncLSGrabber(active && cfg.hideLSGrabber);
  every(5.0, () => {
    if (!active) return;
    timerTick++;
    const fullScan = barRecords.length === 0 || timerTick % 3 === 0;
    syncAllBars(true, true, fullScan, fullScan ? "timer_discover" : "timer");
    if (cfg.hideLSGrabber && (hiddenGrabbers.length === 0 || timerTick % 3 === 0)) {
      syncLSGrabber(true);
    }
  });

  const dev = typeof device !== "undefined" ? device : {};
  log(
    LOG_PREFIX +
      "started model=" +
      (dev.model || "?") +
      " ios=" +
      (dev.system || "?") +
      " hooks=" +
      [
        hData ? "data" : "-",
        hFg ? "fg" : "-",
        hStyle ? "style" : "-",
        hMoveWin ? "moveWin" : "-",
        hSBCCWillDismiss ? "willDismissPrearm" : "-",
      ].join(",")
  );
})();
