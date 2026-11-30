Corner Pizza POS for Windows, version 0.2.3.

**Install:** download `CornerPOS-Setup.exe` and run it. It updates an existing install in place. The installer is not code-signed yet, so if Windows shows "Windows protected your PC", click **More info → Run anyway**.

**Printing, rebuilt as one system**
- Every station printer has its own print queue: the three printers print at the same time, and each printer prints its tickets in order. A slow or offline printer no longer holds up the others.
- Each station prints only the items from its own categories. A station with no items in an order does not print at all, so there are no empty slips.
- Website orders now print on the till: the customer receipt at the cashier and a ticket at each station with matching items. The kitchen screen no longer prints them, so nothing is printed twice. Card orders print once the payment goes through.
- Tickets start right at the top of the slip, with large, sharp text (printed as a black-and-white picture, so no blank slips).
- A ticket that would come out blank is never printed; the till shows the reason instead.
- Clear messages for every problem: printer not installed on this computer, printer offline or out of paper, printer not responding.
- New: Settings → Printers & receipts → "Test service (all printers)" prints a test order to all printers together. Every print job is listed under "Recent print jobs".
