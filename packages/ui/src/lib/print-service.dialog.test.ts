import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrintOptions } from '@posshope/shared';
import { setBridge } from './bridge';
import { printElement, receiptPageHeightMm } from './print-service';

afterEach(() => setBridge(null));

describe('printElement', () => {
  it('prints only the receipt, on a page sized to it, and cleans up afterwards', async () => {
    const seen: Array<{
      options: PrintOptions | undefined;
      isolated: boolean;
      active: boolean;
      pageCss: string;
    }> = [];
    const root = document.createElement('div');
    document.body.appendChild(root);
    Object.defineProperty(root, 'scrollHeight', { value: 600 });
    setBridge({
      print: vi.fn(async (options?: PrintOptions) => {
        seen.push({
          options,
          isolated: document.documentElement.classList.contains('print-isolated'),
          active: root.hasAttribute('data-print-active'),
          pageCss: Array.from(document.head.querySelectorAll('style'))
            .map((style) => style.textContent ?? '')
            .join(''),
        });
        return { ok: true as const };
      }),
    } as never);

    await printElement(root, { paperWidthMm: 80 });

    const heightMm = receiptPageHeightMm(600);
    expect(seen[0]?.options?.pageSize).toEqual({ widthMm: 80, heightMm });
    expect(seen[0]?.isolated).toBe(true);
    expect(seen[0]?.active).toBe(true);
    expect(seen[0]?.pageCss).toContain(`@page { size: 80mm ${heightMm}mm; margin: 0; }`);
    expect(document.documentElement.classList.contains('print-isolated')).toBe(false);
    expect(root.hasAttribute('data-print-active')).toBe(false);
    expect(document.head.innerHTML).not.toContain('@page');
  });

  it('leaves A4 documents on their own page size', async () => {
    const print = vi.fn(async () => ({ ok: true as const }));
    setBridge({ print } as never);
    await printElement(document.createElement('div'));
    expect(print).toHaveBeenCalledWith(
      expect.not.objectContaining({ pageSize: expect.anything() }),
    );
  });

  it('sizes a 600px receipt to about 163mm', () => {
    expect(receiptPageHeightMm(600)).toBe(163);
  });
});
