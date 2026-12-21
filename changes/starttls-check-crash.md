### Fixed
- Checking a mail server that uses STARTTLS (on the admin page, or the background server check) could crash the mail
  service: closing the connection after the TLS handshake made Node exit with a segmentation fault.
