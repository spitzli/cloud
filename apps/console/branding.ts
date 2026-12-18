const tokens = {
  canvas: "canvas", background: "bg", surface: "surface", border: "border",
  text: "text", muted: "text-muted", primary: "ink", onPrimary: "on-ink",
  accent: "teal-700", selection: "teal-50",
};
type Palette = Partial<Record<keyof typeof tokens, string>>;
export type Branding = { productName: string; accentSuffix?: string; light?: Palette; dark?: Palette };

export function parseBranding(value: unknown): Branding | undefined {
  if (value === undefined) return;
  const brand = value as Branding;
  if (!brand || typeof brand.productName !== "string" || !brand.productName.trim() || brand.productName.length > 64 ||
    (brand.accentSuffix !== undefined && (typeof brand.accentSuffix !== "string" || !brand.productName.endsWith(brand.accentSuffix)))) {
    throw new Error("Invalid branding product name or suffix");
  }
  for (const palette of [brand.light, brand.dark]) {
    if (palette === undefined) continue;
    if (!palette || typeof palette !== "object" || Array.isArray(palette) ||
      Object.entries(palette).some(([name, color]) => !Object.hasOwn(tokens, name) || typeof color !== "string" || !/^#[\da-f]{6}$/i.test(color))) {
      throw new Error("Invalid branding palette");
    }
  }
  return brand;
}

export function brandStyles(brand?: Branding): string {
  function rules(palette?: Palette) {
    return Object.entries(tokens).map(([name, token]) => {
      const color = palette?.[name as keyof Palette];
      return color ? `--sz-${token}:${color};` : "";
    }).join("");
  }
  return brand ? `:root{${rules(brand.light)}}@media(prefers-color-scheme:dark){:root{${rules(brand.dark)}}}` : "";
}
