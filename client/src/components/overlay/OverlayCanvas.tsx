interface OverlayCanvasProps {
  label: string;
  /** Width over height. */
  aspect: number;
  canvasRef: (el: HTMLCanvasElement | null) => void;
}

/** A canvas sized off the item's overlay size, drawn each frame by the overlay's loop. */
export function OverlayCanvas({ label, aspect, canvasRef }: OverlayCanvasProps) {
  return (
    <canvas
      ref={canvasRef}
      role="img"
      aria-label={label}
      className="block drop-shadow"
      style={{
        height: 'calc(var(--overlay-size) * 100cqh)',
        width: `calc(var(--overlay-size) * ${aspect * 100}cqh)`,
      }}
    />
  );
}
