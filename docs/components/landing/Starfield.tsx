type StarfieldProps = {
  className?: string;
};

const STARFIELD_LAYERS = [
  { key: "base", className: "landing-starfield-base" },
  { key: "twinkle-a", className: "landing-starfield-twinkle landing-starfield-twinkle--a" },
  { key: "twinkle-b", className: "landing-starfield-twinkle landing-starfield-twinkle--b" },
] as const;

// 星空用无缝的预渲染星图做循环上流：外层只跑一个 translateY 合成层动画，
// 两组高亮星点错峰闪烁。运行时没有 canvas、rAF 或整屏逐帧重绘，
// 同时保留持续向上的流动感与更密的星点。
export function Starfield({ className = "" }: StarfieldProps) {
  return (
    <div aria-hidden="true" className={`landing-starfield landing-starfield--page ${className}`.trim()}>
      <div className="landing-starfield-drift">
        {STARFIELD_LAYERS.map((layer) => (
          <div className={`landing-starfield-layer ${layer.className}`} key={layer.key} />
        ))}
      </div>
    </div>
  );
}
