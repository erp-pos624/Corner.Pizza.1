Corner Pizza POS for Windows, version 0.2.4.

**Install:** download `CornerPOS-Setup.exe` and run it. It updates an existing install in place. The installer is not code-signed yet, so if Windows shows "Windows protected your PC", click **More info → Run anyway**.

**Printing works like a restaurant POS now**
- Tickets are sent to the thermal printers in their own language (ESC/POS), the way restaurant POS systems print. The Windows printer driver no longer draws the ticket, so it can't drop text, shrink the page or add blank paper.
- USB printers still go through the Windows print queue, by the same printer names you saved. Network printers get the ticket straight over the network (port 9100).
- After each ticket the till checks the Windows print queue. If a ticket is stuck, it says why: printer offline, out of paper, paused, or an error.
- New: Settings → Printers & receipts → **Check printers**. It shows each station's live state without printing anything: ready, not installed on this computer, offline, out of paper, or tickets stuck in the queue, with the port and driver.
- Order and category rules are the same as before: each station prints only its own categories, website orders print on the till, and the receipt goes to the cashier.

If a printer's driver refuses tickets ("does not accept raw data"), switch that printer to the maker's driver or Windows' "Generic / Text Only" driver. Check printers will name the printer.
