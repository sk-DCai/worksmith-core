/** Same defaults used in service dispatch and the desktop approval preview. */
export function mediaVideoDefaults(
  pricing: Record<string, unknown>,
  capabilitiesInput: Record<string, unknown> | undefined
) {
  const capabilities = capabilitiesInput;
  const numberDefault = (key: string, preferred: number) => {
    const values = capabilities?.[key];
    if (!Array.isArray(values)) throw new Error('Missing video capabilities');
    const numbers = values.filter(
      (v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0
    );
    const selected = numbers.includes(preferred) ? preferred : numbers[0];
    if (selected === undefined) throw new Error('Missing video default');
    return selected;
  };
  const stringDefault = (key: string, preferred: string) => {
    const values = capabilities?.[key];
    if (!Array.isArray(values)) throw new Error('Missing video capabilities');
    const strings = values.filter((v): v is string => typeof v === 'string');
    const selected = strings.includes(preferred) ? preferred : strings[0];
    if (!selected) throw new Error('Missing video default');
    return selected;
  };
  return {
    seconds: numberDefault('supported_durations_seconds', 8),
    resolution: cheapestResolution(pricing, capabilities?.supported_resolutions),
    aspectRatio: stringDefault('supported_aspect_ratios', '16:9'),
  };
}

/** Per-second rates are directly comparable. Token-priced tiers also change token
 * count with pixel area, so choose the smallest supported frame when no total
 * per-second price is published, rather than comparing unlike token quantities. */
function cheapestResolution(pricing: Record<string, unknown>, supported: unknown): string {
  if (!Array.isArray(supported)) throw new Error('Missing video resolutions');
  const rows = Array.isArray(pricing.video_duration_pricing)
    ? (pricing.video_duration_pricing as Record<string, unknown>[])
    : [];
  const height = (value: string) =>
    Number(
      ({ hd: '720', fhd: '1080', '2k': '1440', '4k': '2160' } as Record<string, string>)[value] ??
        value.replace('p', '')
    );
  const rate = (resolution: string) => {
    const applicable = rows.filter(
      (row) =>
        row.resolution === resolution &&
        row.audio !== true &&
        !['image_to_video', 'reference_to_video'].includes(String(row.mode))
    );
    const rates = applicable.map((row) => Number(row.cost_per_second)).filter(Number.isFinite);
    return rates.length ? Math.max(...rates) : Infinity;
  };
  const resolutions = supported.filter((value): value is string => typeof value === 'string');
  resolutions.sort((a, b) => rate(a) - rate(b) || height(a) - height(b));
  if (!resolutions[0]) throw new Error('Missing video default');
  return resolutions[0];
}
