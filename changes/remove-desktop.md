### Removed
- **Everything that existed only for a desktop app.** NCMail is a Nextcloud webmail component again: the Calendar and
  Contacts views and their routes, the desktop bridge (menu-bar feed, window title bar, native window looks, Talk app
  choice, the Nextcloud address setting), the desktop token (`NCMAIL_DESKTOP_TOKEN`) and its routes, queued changes while
  the mail server is unreachable (`NCMAIL_OFFLINE_CHANGES`), offline copies of message bodies (`NCMAIL_OFFLINE_DAYS`) and
  certificates from the computer's own store (`NCMAIL_TRUSTED_CERTS`). The data only these used is dropped on upgrade.
- **The macOS, KDE and GNOME themes.** Anyone using one gets Automatic.
