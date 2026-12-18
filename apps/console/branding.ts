const tokens = {
  canvas: "canvas", background: "bg", surface: "surface", border: "border",
  text: "text", muted: "text-muted", primary: "ink", onPrimary: "on-ink",
  accent: "teal-700", selection: "teal-50",
  sidebarBackground: "sidebar-bg", sidebarText: "sidebar-fg",
};
type Palette = Partial<Record<keyof typeof tokens, string>>;
export type Branding = {
  productName: string; accentSuffix?: string;
  logo?: string; darkLogo?: string;
  favicon?: string; darkFavicon?: string;
  docsLogo?: string; darkDocsLogo?: string;
  colorScheme?: "system" | "light";
  light?: Palette; dark?: Palette;
};

export function parseBranding(value: unknown): Branding | undefined {
  if (value === undefined) return;
  const brand = value as Branding;
  if (!brand || typeof brand.productName !== "string" || !brand.productName.trim() || brand.productName.length > 64 ||
    (brand.accentSuffix !== undefined && (typeof brand.accentSuffix !== "string" || !brand.productName.endsWith(brand.accentSuffix)))) {
    throw new Error("Invalid branding product name or suffix");
  }
  if (brand.colorScheme !== undefined && brand.colorScheme !== "system" && brand.colorScheme !== "light") {
    throw new Error("Invalid branding color scheme");
  }
  if ((brand.darkLogo !== undefined && !brand.logo) || (brand.darkDocsLogo !== undefined && !brand.docsLogo)
    || (brand.darkFavicon !== undefined && !brand.favicon)) throw new Error("Missing default branding image");
  for (const logo of [brand.logo, brand.darkLogo, brand.docsLogo, brand.darkDocsLogo, brand.favicon, brand.darkFavicon]) {
    if (logo === undefined) continue;
    if (typeof logo !== "string" || logo.length > 131072 || !/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(logo)) {
      throw new Error("Expected an embedded PNG branding logo");
    }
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
  if (!brand) return "";
  const logo = brand.logo ? `--sidebar-logo-filter:none;--brand-logo:url('${brand.logo}');` : "";
  const inverse = brand.darkLogo ? `--sidebar-logo:url('${brand.darkLogo}');` : brand.logo ? "--sidebar-logo:var(--brand-logo);" : "";
  return `:root{${rules(brand.light)}${logo}${inverse}}
    @media(prefers-color-scheme:dark){:root:not([data-spitzli-theme="light"]){${rules(brand.dark)}${brand.darkLogo ? "--brand-logo:var(--sidebar-logo);" : ""}}}`;
}


// Only parsed PNG data URLs are accepted. No external image hosts are needed.
export function faviconLinks(brand?: Branding) {
  if (!brand?.favicon) return "";
  const icon = `<link rel="icon" type="image/png" href="${brand.favicon}">`;
  return brand.darkFavicon
    ? icon + `<link rel="icon" type="image/png" media="(prefers-color-scheme: dark)" href="${brand.darkFavicon}">` : icon;
}
