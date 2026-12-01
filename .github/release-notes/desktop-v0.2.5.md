Corner Pizza POS for Windows, version 0.2.5.

**Install:** download `CornerPOS-Setup.exe` and run it. It updates an existing install in place. The installer is not code-signed yet, so if Windows shows "Windows protected your PC", click **More info → Run anyway**.

**Fixed: "The Windows print agent did not answer in time"**
- In 0.2.4 all printers shared one print helper. If one printer was slow to take a ticket, for example switched off while Windows prints to it directly, every other ticket of the order waited behind it and failed with this message.
- Each printer now has its own print helper. A printer that is off or slow only delays its own tickets; the others print at once.
- The helpers start with the app, so the first order after opening the app does not wait for them.
- Printer and queue status are read straight from the Windows print spooler, which is faster and more reliable than before.

**Clearer messages and logs**
- A printer that is slow to take a ticket gets a warning naming that printer ("the printer is taking the ticket slowly… check that it is switched on and connected"). If it gets stuck before Windows has the ticket, the message says exactly where it stopped.
- **Check printers** now also points out printers that Windows prints to directly, without spooling ("Print directly to the printer").
- New **Open print logs** button under "Recent print jobs on this computer". It opens the folder with `print-log.jsonl` and `print-agent.log`, which record every step of every ticket.

Order and category rules, templates and website order printing are unchanged.
