// Each family of engraved lines interpolates between two cubic Bézier paths.
// Build the static artwork once, outside the clock render.
function waves(lines: number, first: number[], last: number[]) {
  const paths = Array.from({ length: lines }, (_, i) => {
    const [y, ...curve] = first.map((n, j) => (n + (last[j] - n) * i / (lines - 1)).toFixed(1));
    return `M0 ${y}C${curve.join(' ')}`;
  });
  return (
    <g>
      <path stroke="none" fill="var(--ground)" d={paths[0] + 'V240H0Z'} />
      <path d={paths.join('')} />
    </g>
  );
}

export const engraving = (
  <svg className="waves" aria-hidden="true" viewBox="0 0 840 240" preserveAspectRatio="none" fill="none" strokeWidth="1.1">
    {waves(30, [162,159,210,294,158,454,182,622,207,664,-22,840,15], [197.8,191.9,188.7,297.9,234.4,464.6,210,652,182.8,738.4,197.4,840,198.7])}
    {waves(20, [185,154,217,297,149,463,176,622,202,723,29,840,78], [226.8,119.8,181.9,290.4,241.2,463,222.6,625.8,203.9,710.7,200,840,203.4])}
    {waves(16, [151,153,115,305,240,484,204,612,176,754,172,840,105], [211,142.7,206.9,318.1,226.9,472.8,221.8,669.2,217.3,804.6,193.6,840,195])}
    {waves(13, [201,185,132,264,180,415,205,617,239,711,123,840,152], [220.4,125,215.1,265.8,217.8,436.2,222.5,640.1,227.9,736.8,208.8,840,211.1])}
  </svg>
);

export function Horizon({ sunOffset }: { sunOffset?: number }) {
  return (
    <div aria-hidden="true" className="horizon">
      {sunOffset != null && <div className="sun" style={{ transform: `translateY(${sunOffset}%)` }} />}
      {engraving}
    </div>
  );
}
