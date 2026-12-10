// Text colour for a coloured background: black or white, whichever reads better (WCAG contrast).

/** WCAG relative luminance of a "#rgb" / "#rrggbb" colour (alpha ignored), or null if it isn't one. */
export function luminance(color: string): number | null {
	const m = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(color.trim());
	if (!m) return null;
	let hex = m[1];
	if (hex.length <= 4) hex = [...hex].map((c) => c + c).join("");
	const [r, g, b] = [0, 2, 4].map((i) => {
		const c = parseInt(hex.slice(i, i + 2), 16) / 255;
		return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two luminances (1 to 21). */
export function contrastRatio(a: number, b: number): number {
	return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** Black or white text on `background`, whichever has the higher contrast. White for a colour it can't read. */
export function textColorOn(background: string): "#000000" | "#ffffff" {
	const l = luminance(background);
	if (l === null) return "#ffffff";
	return contrastRatio(l, 0) > contrastRatio(l, 1) ? "#000000" : "#ffffff";
}
