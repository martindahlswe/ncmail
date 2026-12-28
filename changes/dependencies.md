### Security
- Updated `imapflow` and `mailparser`, which talk to mail servers and read mail, to versions without known ways for a mail server or a crafted message to stall the mail service.
- Updated `nodemailer` to 11: a mail server can no longer stall the mail service while signing in to send, and an address that could be read in two ways is refused instead of guessed at.
