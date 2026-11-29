import type { PrintResult } from '@posshope/shared';
import { api } from './api';

const ACTIVE_ATTR = 'data-print-active';
const ISOLATED_CLASS = 'print-isolated';
const MM_PER_PX = 25.4 / 96;

/** Page height for a receipt of `heightPx` CSS pixels, with a small tail. */
export function receiptPageHeightMm(heightPx: number): number {
  return Math.max(Math.ceil(heightPx * MM_PER_PX) + 4, 40);
}

/**
 * Prints only `root` through the system print dialog.
 *
 * The app used to print its whole window with everything except the receipt
 * made invisible. Invisible content still takes up space, so a tall screen
 * paginated into several blank pages ("pages 1-4"). Here the rest of the page
 * is removed from layout for the print (see `.print-isolated` in index.css),
 * and for thermal paper the page is sized to the receipt so it comes out as
 * one receipt-length page.
 */
export async function printElement(
  root: HTMLElement | null,
  options: { paperWidthMm?: number } = {},
): Promise<PrintResult> {
  if (!root) return api.print();
  const html = document.documentElement;
  let pageStyle: HTMLStyleElement | null = null;
  let pageSize: { widthMm: number; heightMm: number } | undefined;

  root.setAttribute(ACTIVE_ATTR, '');
  html.classList.add(ISOLATED_CLASS);
  if (options.paperWidthMm) {
    const heightMm = receiptPageHeightMm(root.scrollHeight);
    pageSize = { widthMm: options.paperWidthMm, heightMm };
    pageStyle = document.createElement('style');
    pageStyle.textContent = `@page { size: ${options.paperWidthMm}mm ${heightMm}mm; margin: 0; }`;
    document.head.appendChild(pageStyle);
  }
  try {
    return await api.print(pageSize ? { pageSize } : undefined);
  } finally {
    root.removeAttribute(ACTIVE_ATTR);
    html.classList.remove(ISOLATED_CLASS);
    pageStyle?.remove();
  }
}
