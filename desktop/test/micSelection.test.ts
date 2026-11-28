import { describe, expect, it } from "vitest";
import type { AudioDeviceDto, AudioOptionsDto } from "../src/lib/bridge";
import {
  defaultAudioDeviceId,
  disconnectedMicDeviceId,
  micDeviceConnected,
  micDeviceIdForCheck,
  resolveAudioOptions,
} from "../src/lib/micSelection";

const builtIn: AudioDeviceDto = { id: "built-in", name: "MacBook Pro Microphone", is_default: true };
const usb: AudioDeviceDto = { id: "usb", name: "USB Mic", is_default: false };

function options(change: Partial<AudioOptionsDto> = {}): AudioOptionsDto {
  return { includeSystemAudio: true, includeMic: true, micDeviceId: "usb", reduceNoise: false, ...change };
}

describe("defaultAudioDeviceId", () => {
  it("prefers the system default, then the first device", () => {
    expect(defaultAudioDeviceId([usb, builtIn])).toBe("built-in");
    expect(defaultAudioDeviceId([usb, { ...builtIn, is_default: false }])).toBe("usb");
    expect(defaultAudioDeviceId([])).toBeNull();
  });
});

describe("micDeviceConnected", () => {
  it("is true only when the saved mic is in the device list", () => {
    expect(micDeviceConnected(options(), [builtIn, usb])).toBe(true);
    expect(micDeviceConnected(options(), [builtIn])).toBe(false);
    expect(micDeviceConnected(options({ micDeviceId: null }), [builtIn, usb])).toBe(false);
  });
});

describe("resolveAudioOptions", () => {
  it("uses the preferred mic while it is connected", () => {
    const saved = options();
    expect(resolveAudioOptions(saved, [builtIn, usb])).toEqual(saved);
  });

  it("falls back to the system default for this recording when the mic is missing", () => {
    expect(resolveAudioOptions(options(), [builtIn])).toEqual(options({ micDeviceId: null }));
  });

  it("clears the device when the mic is off", () => {
    expect(resolveAudioOptions(options({ includeMic: false }), [builtIn, usb])).toEqual(
      options({ includeMic: false, micDeviceId: null }),
    );
  });

  it("never changes the saved preference", () => {
    const saved = options();
    resolveAudioOptions(saved, []);
    expect(saved.micDeviceId).toBe("usb");
  });
});

describe("disconnectedMicDeviceId", () => {
  it("names the preferred mic only when it is on, saved and missing", () => {
    expect(disconnectedMicDeviceId(options(), [builtIn])).toBe("usb");
    expect(disconnectedMicDeviceId(options(), [builtIn, usb])).toBeNull();
    expect(disconnectedMicDeviceId(options({ includeMic: false }), [builtIn])).toBeNull();
    expect(disconnectedMicDeviceId(options({ micDeviceId: null }), [builtIn])).toBeNull();
  });
});

describe("micDeviceIdForCheck", () => {
  it("checks the preferred mic when connected, else the real default device", () => {
    expect(micDeviceIdForCheck(options(), [builtIn, usb])).toBe("usb");
    expect(micDeviceIdForCheck(options(), [builtIn])).toBe("built-in");
    expect(micDeviceIdForCheck(options({ micDeviceId: null }), [usb, builtIn])).toBe("built-in");
    expect(micDeviceIdForCheck(options(), [])).toBeNull();
  });

  it("checks nothing when the mic is off", () => {
    expect(micDeviceIdForCheck(options({ includeMic: false }), [builtIn, usb])).toBeNull();
  });
});
