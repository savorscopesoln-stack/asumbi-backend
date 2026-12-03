INVIGILATOR APP - offline exams
================================

WHAT YOU NEED
  - The invigilator laptop (Windows 10/11 or macOS) with Node.js 18 or newer
    (free, https://nodejs.org, choose LTS).
  - Exam-room Wi-Fi WITHOUT internet: the laptop's own hotspot, or a router
    with no internet cable.

ONCE, ON THE INVIGILATOR LAPTOP
  1. Unzip this folder somewhere permanent, e.g. Documents\Invigilator.
  2. Windows: double-click allow-firewall.cmd and press Yes.
  3. Double-click start-invigilator.cmd (Windows) or start-invigilator.command
     (macOS: right-click, Open, the first time). The dashboard opens in the
     browser at http://127.0.0.1:8090.
  4. On the school site: Invigilation, Rooms, Add room. Copy the room key and
     paste it into the dashboard.

ONCE, ON EACH WINDOWS STUDENT LAPTOP / LAB PC
  Copy install-certificate.cmd and school-exams-ca.crt to the laptop (a USB
  stick is fine), double-click install-certificate.cmd and press Yes.
  macOS laptops need nothing: the offline exams .seb file carries the
  certificate.

EVERY EXAM DAY
  Morning, with internet:
    - Start the app and press "Download today's papers". This also renews
      the certificate for this laptop's Wi-Fi address.
    - Students download their papers on the school site in Safe Exam Browser
      (Offline exams).
  Exam:
    - Switch this laptop to the exam-room Wi-Fi / hotspot, no internet.
    - Read out the exam password when the paper's time starts.
    - Watch the dashboard. Stop, add time or allow a reopen from the table.
  After the last paper:
    - Connect this laptop to the internet. The copies upload on their own
      within a minute, or press "Upload to school".
    - Students reconnect to the internet; their laptops upload too.

ADDRESS
  The certificate covers this laptop's private addresses at the moment you
  press Download, plus 192.168.137.1 (Windows Mobile Hotspot) and
  192.168.2.1 (macOS Internet Sharing). If the exam-room router gives the
  laptop a different address, set it under Room settings and press Download
  again while online.

DATA
  Everything is kept in the data folder next to app.js. Answers are stored
  encrypted. Do not delete the folder until the dashboard shows nothing left
  to upload.
