### Added
- **Contacts.** A Contacts view next to Mail and Calendar shows the people in your address books (Nextcloud's, or any
  CardDAV server's connected under Calendars and contacts): search, a contact's addresses, phone numbers, postal
  addresses, websites, birthday and notes, and Write email. Add, change and delete contacts; the change is made on the
  server, keeps what this view does not show (photos, custom fields, labels), and never overwrites a change made
  meanwhile in another app. Read-only address books can only be read.
- **Certificates from the computer's own store.** A desktop app can hand the service the certificates the computer keeps
  (`NCMAIL_TRUSTED_CERTS`, a PEM file read again when it changes): a message signed with one of them is trusted for the
  addresses the certificate names.
- A desktop app's menu can open Settings and switch between Mail, Calendar and Contacts.
