Corner Pizza POS for Windows, version 0.2.2.

**Install:** download `CornerPOS-Setup.exe` and run it. It updates an existing install in place. The installer is not code-signed yet, so if Windows shows "Windows protected your PC", click **More info → Run anyway**.

**Fixed**
- Blank tickets: station tickets and receipts no longer come out as blank paper. Each ticket is now printed as a sharp black-and-white picture at the printer's own resolution, which thermal printer drivers print reliably.
- A ticket is never printed blank: if it has no content, the till shows an error instead.
- Larger, bolder text on every ticket and receipt.
- No blank paper at the top of tickets.
- Printers deleted or re-added in the dashboard are picked up by the till within seconds.
