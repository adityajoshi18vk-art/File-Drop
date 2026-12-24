# File Drop: Project Document

> Transcribed from `FileDrop Project Document.docx` (Draft v1 · 24 December 2026). That `.docx` file remains untouched in the repository root.

## 1. Summary

File Drop is a web app that moves a file from your phone to a shared computer without signing in to any account on that computer. The lab PC shows a QR code, you scan it, pick a file, confirm, and the file appears on the PC.

The first use case is a C++ practical: the question PDF is in Google Classroom on your phone, and you need it on the lab PC.

“File Drop” is a working name. Check that the name and a domain are free before publishing.

## 2. Goals and Limits

### Goals for v1

- No login and no installation on either device.
- A first-time user finishes a transfer in under 30 seconds.
- Works when the phone is on mobile data and the PC is on college internet.
- Files are removed automatically.

### Not in v1

- User accounts, file history, or cloud storage.
- Google Classroom integration.
- Native mobile apps.
- Files over 25 MB, or several files at once.
- Offline or local network transfer.

## 3. Requirements

| ID  | Requirement                                                   | Priority |
| --- | ------------------------------------------------------------- | -------- |
| F1  | Create a session and show it as a QR code                     | Must     |
| F2  | Join a session from the phone                                 | Must     |
| F3  | Upload one file up to 25 MB with a progress bar               | Must     |
| F4  | Receiver sees the file within 3 seconds of upload finishing   | Must     |
| F5  | Session and file expire after 10 minutes                      | Must     |
| F6  | Delete the file when the receiver taps Done                   | Must     |
| F7  | Send text, links, and code snippets                           | Should   |
| F8  | Upload first and collect with a 6-digit code + phone approval | Should   |
| F9  | Android share target from other apps                          | Could    |

**Allowed types in v1:** `PDF`, `DOCX`, `PPTX`, `XLSX`, `PNG`, `JPG`, `TXT`, `C`, `CPP`, `H`, and `ZIP` (drop `ZIP` if abuse appears).

**Quality requirements:** HTTPS everywhere, usable on a 360 px wide screen, works in current Chrome, Edge, Firefox, and Safari, buttons usable by keyboard, and plain error messages that say what to do next.

## 4. Screens

| Screen   | Device | Contents                                        |
| -------- | ------ | ----------------------------------------------- |
| Home     | Both   | Two large buttons: Receive and Send             |
| Waiting  | PC     | QR, match number, countdown, Cancel             |
| Compose  | Phone  | File picker, text box, match number, Send       |
| Sending  | Phone  | Progress bar, Cancel                            |
| Received | PC     | File name, size, sender warning, Download, Done |
| Finished | Both   | Confirmation that the file was deleted          |
| Error    | Both   | Expired, too large, wrong type, no connection   |

## 5. Later Versions

1. Return path: send `.cpp` files and output screenshots from PC to phone.
2. Android share target (`Share → File Drop`).
3. Google Drive picker on the phone.
4. End-to-end encryption in the browser.
5. Multiple files and a teacher mode sending one file to many PCs.
