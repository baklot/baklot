/**
 * The one place the page's main region has its children replaced or cleared. `data-draws` counts every replacement, so a reader of the
 * page (the proof's measurement) can tell that a read was taken across two screens. A test fails on any other write to `main`'s children
 * under this directory (test/main-region.test.ts), so a new screen cannot replace the region without being counted.
 */
export function replaceMain(main: HTMLElement, ...nodes: Node[]): void {
  main.replaceChildren(...nodes);
  main.dataset.draws = String(Number(main.dataset.draws ?? "0") + 1);
}
