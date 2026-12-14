// Types for engine-a-palette.mjs (rp1-home#3595). The module is plain JavaScript so theme.mjs and the check scripts
// can read it without TypeScript or three.js.

export type EngineASharedKey =
  | "clayLight" | "clayMid" | "clayDark" | "graphite"
  | "orange" | "cobalt" | "ember" | "teal" | "gold"
  | "edge"
  | "keyLight" | "fillLight" | "rimLight"
  | "glass" | "airSecondary"
  | "flameCore" | "flameMid" | "flameTail"
  | "plumeCore" | "plumeHot" | "plumeMid" | "plumeTail"
  | "sparkHot" | "sparkMid" | "sparkTail"
  | "ribbonHighlight";

export type EngineASchemeKey = "background" | "hemiSky" | "hemiGround" | "dimTarget" | "shadow" | "contact" | "ring";

export interface EngineAPalette {
  shared: Record<EngineASharedKey, string>;
  light: Record<EngineASchemeKey, string>;
  dark: Record<EngineASchemeKey, string>;
}

export const ENGINE_A_SHARED_KEYS: readonly EngineASharedKey[];
export const ENGINE_A_SCHEME_KEYS: readonly EngineASchemeKey[];
export const ENGINE_A_TONE_KEYS: readonly ("clayLight" | "clayMid" | "clayDark" | "graphite")[];
export const ENGINE_A_ACCENT_KEYS: readonly ("orange" | "cobalt" | "ember" | "teal" | "gold")[];
export const ENGINE_A_BUILTIN: Readonly<EngineAPalette>;
export const ENGINE_A_FIXED: Readonly<{ neutral: string; off: string }>;
export const ENGINE_A_DERIVATIONS: Readonly<Record<"meniscus", Readonly<{ rule: "lift"; toward: string; amount: number }>>>;

export function isHexColour(v: unknown): v is string;
export function hexToNumber(hex: string): number;
export function numberToHex(n: number): string;
export function liftTowardWhite(hex: string, amount: number): string;
export function resolveEngineAPalette(source: unknown): EngineAPalette;
