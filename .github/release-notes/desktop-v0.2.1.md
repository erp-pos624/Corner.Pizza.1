Corner Pizza POS for Windows, version 0.2.1.

**Install:** download `CornerPOS-Setup.exe` and run it. It updates an existing install in place. The installer is not code-signed yet, so if Windows shows "Windows protected your PC", click **More info → Run anyway**.

**Fixed**
- Station printing: every station printer prints again. Tickets are sent to the printers one after another (kitchen stations first, then the receipt) instead of all at once, which made all but the last printer miss their tickets.
- A printer that is offline, paused or out of paper now shows a warning on the till; the ticket waits in the Windows print queue.
- Items whose category is not assigned to any kitchen printer are named on the till.
- Settings → Printers shows each printer's state on this computer and the recent print jobs.
- Toppings are offered on pizzas only.
