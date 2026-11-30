Corner Pizza POS for Windows, version 0.2.3.

**Install:** download `CornerPOS-Setup.exe` and run it. It updates an existing install in place. The installer is not code-signed yet, so if Windows shows "Windows protected your PC", click **More info → Run anyway**.

**Printing, rebuilt as one system**
- Every station printer has its own print queue: printers work at the same time, and each printer prints its tickets in order. A slow or offline printer no longer holds up the others.
- Tickets are still printed as sharp black-and-white pictures (no blank slips), with the larger text from 0.2.2.
- A ticket that would come out blank is never printed; the till shows the reason instead.
- Clear messages for every problem: printer not installed on this computer, printer offline or out of paper, printer not responding.
- Every print job is listed under Settings → Printers → Recent print jobs.
