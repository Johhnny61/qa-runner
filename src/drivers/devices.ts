import { devices } from "@playwright/test";
import {
  DEVICE_SELECTORS,
  expandDeviceSelectors,
  type DeviceClass,
  type DeviceSelector,
  type Orientation,
  type ResolvedOrientation,
} from "../contracts/schema.js";

export type PlaywrightBrowserName = "chromium" | "webkit";

export interface DeviceViewport {
  readonly width: number;
  readonly height: number;
}

export interface DeviceProfile {
  readonly deviceClass: DeviceClass;
  readonly displayName: string;
  readonly preset?: string;
  readonly browserName: PlaywrightBrowserName;
  readonly viewport: DeviceViewport;
  readonly screen?: DeviceViewport;
  readonly userAgent: string;
  readonly deviceScaleFactor: number;
  readonly isMobile: boolean;
  readonly hasTouch: boolean;
  readonly orientation: ResolvedOrientation;
  readonly engineLimitations: string;
}

interface PlaywrightPreset {
  readonly userAgent: string;
  readonly viewport: DeviceViewport;
  readonly screen?: DeviceViewport;
  readonly deviceScaleFactor: number;
  readonly isMobile: boolean;
  readonly hasTouch: boolean;
  readonly defaultBrowserType?: string;
}

interface FallbackProfile {
  readonly browserName: PlaywrightBrowserName;
  readonly viewport: DeviceViewport;
  readonly screen?: DeviceViewport;
  readonly userAgent: string;
  readonly deviceScaleFactor: number;
  readonly isMobile: boolean;
  readonly hasTouch: boolean;
}

interface DeviceSpec {
  readonly displayName: string;
  readonly preset: string;
  readonly orientationCapable: boolean;
  readonly limitations: string;
  readonly fallback: FallbackProfile;
}

const WEBKIT_LIMITATION =
  "WebKit in Playwright is not real iOS Safari: no Apple hardware, no iOS version fidelity, no native keyboard, scroll physics or GPU.";
const CHROMIUM_MOBILE_LIMITATION =
  "Chromium mobile emulation is not a real Android device: no OEM browser, radio, sensors or native performance characteristics.";
const DESKTOP_LIMITATION =
  "Desktop emulation runs on the host machine; OS fonts, GPU, input devices and browser chrome may differ from end users.";

/** Presets were verified against @playwright/test 1.66.0; fallbacks keep the runner usable if a preset disappears. */
export const PLAYWRIGHT_PRESET_NAMES = {
  "android-phone": "Pixel 7",
  "ios-phone": "iPhone 14",
  desktop: "Desktop Chrome",
  "desktop-webkit": "Desktop Safari",
  ipad: "iPad Pro 11",
  "android-tablet": "Galaxy Tab S9",
} as const satisfies Record<DeviceClass, string>;

const SPECS: Record<DeviceClass, DeviceSpec> = {
  "android-phone": {
    displayName: "Android phone",
    preset: PLAYWRIGHT_PRESET_NAMES["android-phone"],
    orientationCapable: true,
    limitations: CHROMIUM_MOBILE_LIMITATION,
    fallback: {
      browserName: "chromium",
      viewport: { width: 412, height: 839 },
      screen: { width: 412, height: 915 },
      userAgent:
        "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
      deviceScaleFactor: 2.625,
      isMobile: true,
      hasTouch: true,
    },
  },
  "ios-phone": {
    displayName: "iPhone",
    preset: PLAYWRIGHT_PRESET_NAMES["ios-phone"],
    orientationCapable: true,
    limitations: WEBKIT_LIMITATION,
    fallback: {
      browserName: "webkit",
      viewport: { width: 390, height: 664 },
      screen: { width: 390, height: 844 },
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    },
  },
  desktop: {
    displayName: "Desktop Chromium",
    preset: PLAYWRIGHT_PRESET_NAMES.desktop,
    orientationCapable: false,
    limitations: DESKTOP_LIMITATION,
    fallback: {
      browserName: "chromium",
      viewport: { width: 1280, height: 720 },
      screen: { width: 1920, height: 1080 },
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      deviceScaleFactor: 1,
      isMobile: false,
      hasTouch: false,
    },
  },
  "desktop-webkit": {
    displayName: "Desktop WebKit",
    preset: PLAYWRIGHT_PRESET_NAMES["desktop-webkit"],
    orientationCapable: false,
    limitations: WEBKIT_LIMITATION,
    fallback: {
      browserName: "webkit",
      viewport: { width: 1280, height: 720 },
      screen: { width: 1792, height: 1120 },
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
      deviceScaleFactor: 2,
      isMobile: false,
      hasTouch: false,
    },
  },
  ipad: {
    displayName: "iPad",
    preset: PLAYWRIGHT_PRESET_NAMES.ipad,
    orientationCapable: true,
    limitations: WEBKIT_LIMITATION,
    fallback: {
      browserName: "webkit",
      viewport: { width: 834, height: 1194 },
      userAgent:
        "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    },
  },
  "android-tablet": {
    displayName: "Android tablet",
    preset: PLAYWRIGHT_PRESET_NAMES["android-tablet"],
    orientationCapable: true,
    limitations: CHROMIUM_MOBILE_LIMITATION,
    fallback: {
      browserName: "chromium",
      viewport: { width: 640, height: 1024 },
      userAgent:
        "Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      deviceScaleFactor: 2.5,
      isMobile: true,
      hasTouch: true,
    },
  },
};

function getPreset(name: string): PlaywrightPreset | undefined {
  return (devices as Record<string, PlaywrightPreset | undefined>)[name];
}

function swap(viewport: DeviceViewport): DeviceViewport {
  return { width: viewport.height, height: viewport.width };
}

function oriented(viewport: DeviceViewport, orientation: ResolvedOrientation): DeviceViewport {
  const wide = viewport.width > viewport.height;
  if (orientation === "portrait" && wide) return swap(viewport);
  if (orientation === "landscape" && !wide) return swap(viewport);
  return { ...viewport };
}

function buildProfile(deviceClass: DeviceClass, orientation: ResolvedOrientation): DeviceProfile {
  const spec = SPECS[deviceClass];
  const preset = getPreset(spec.preset);
  const source: FallbackProfile = preset
    ? {
        browserName: preset.defaultBrowserType === "webkit" ? "webkit" : spec.fallback.browserName,
        viewport: preset.viewport,
        ...(preset.screen ? { screen: preset.screen } : {}),
        userAgent: preset.userAgent,
        deviceScaleFactor: preset.deviceScaleFactor,
        isMobile: preset.isMobile,
        hasTouch: preset.hasTouch,
      }
    : spec.fallback;

  const effectiveOrientation: ResolvedOrientation = spec.orientationCapable
    ? orientation
    : source.viewport.width > source.viewport.height
      ? "landscape"
      : "portrait";
  const viewport = spec.orientationCapable ? oriented(source.viewport, effectiveOrientation) : { ...source.viewport };
  const screen = source.screen
    ? spec.orientationCapable
      ? oriented(source.screen, effectiveOrientation)
      : { ...source.screen }
    : undefined;

  return {
    deviceClass,
    displayName: spec.displayName,
    ...(preset ? { preset: spec.preset } : {}),
    browserName: source.browserName,
    viewport,
    ...(screen ? { screen } : {}),
    userAgent: source.userAgent,
    deviceScaleFactor: source.deviceScaleFactor,
    isMobile: source.isMobile,
    hasTouch: source.hasTouch,
    orientation: effectiveOrientation,
    engineLimitations: spec.limitations,
  };
}

export function parseDeviceSelectors(input: string | readonly string[]): DeviceSelector[] {
  const tokens = (typeof input === "string" ? input.split(",") : input.flatMap((value) => value.split(",")))
    .map((value) => value.trim())
    .filter(Boolean);
  if (tokens.length === 0) throw new Error("No devices selected");
  const known = new Set<string>(DEVICE_SELECTORS);
  const result: DeviceSelector[] = [];
  for (const token of tokens) {
    if (!known.has(token)) {
      throw new Error(`Unknown device selector: ${token}. Valid: ${DEVICE_SELECTORS.join(", ")}`);
    }
    const selector = token as DeviceSelector;
    if (!result.includes(selector)) result.push(selector);
  }
  return result;
}

export function resolveDeviceProfiles(
  input: string | readonly DeviceSelector[],
  orientation: Orientation,
): DeviceProfile[] {
  const selectors = parseDeviceSelectors(input);
  const classes = expandDeviceSelectors(selectors);
  const profiles: DeviceProfile[] = [];
  const seen = new Set<string>();
  for (const deviceClass of classes) {
    const capable = SPECS[deviceClass].orientationCapable;
    const orientations: ResolvedOrientation[] = !capable
      ? ["landscape"]
      : orientation === "both"
        ? ["portrait", "landscape"]
        : [orientation];
    for (const value of orientations) {
      const key = `${deviceClass}:${value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      profiles.push(buildProfile(deviceClass, value));
    }
  }
  return profiles;
}

export function getDeviceProfile(deviceClass: DeviceClass, orientation: ResolvedOrientation): DeviceProfile {
  return buildProfile(deviceClass, orientation);
}

export function supportsOrientation(deviceClass: DeviceClass): boolean {
  return SPECS[deviceClass].orientationCapable;
}
