import { useEffect, type RefObject } from 'react';

type PlotDiv = HTMLElement & { _fullLayout?: { width?: number; height?: number } };

/** Size a Plotly graph to its frame.
 *
 *  Plotly writes a pixel width and height onto the graph div and, with
 *  `responsive: true`, only listens for window resizes. Dragging a sidebar
 *  changes the frame without a window resize, so the plot stays at its old
 *  box and the rest of the tab is empty. */
export function fitPlotlyToFrame(frame: HTMLElement, plot: HTMLElement | null): void {
  const Plotly = (window as unknown as { Plotly?: { relayout?: (gd: HTMLElement, update: { width: number; height: number }) => Promise<unknown> } }).Plotly;
  const gd = plot as PlotDiv | null;
  if (!Plotly?.relayout || !gd?._fullLayout) return;
  const width = Math.floor(frame.clientWidth);
  const height = Math.floor(frame.clientHeight);
  if (width < 2 || height < 2) return;
  if (gd._fullLayout.width === width && gd._fullLayout.height === height) return;
  void Promise.resolve(Plotly.relayout(gd, { width, height })).catch(() => {});
}

/** Keep `plotRef` matched to `frameRef` whenever the frame changes size. */
export function usePlotlyFrameSize(
  frameRef: RefObject<HTMLElement | null>,
  plotRef: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    let raf = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => fitPlotlyToFrame(frame, plotRef.current));
    });
    observer.observe(frame);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [frameRef, plotRef]);
}
