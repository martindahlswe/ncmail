### Changed
- **New groups are group cards** in an address book you can write to, saved on the server at once (an empty one too), and
  they can hold anyone in that server's address books, read-only ones included (such as Nextcloud's "Accounts" book of
  everyone on the server). **Add to group** and **New group…** now also work on read-only contacts. The dialog says where
  the group is kept. Nextcloud's own Contacts app in the browser does not show these groups; Apple's Contacts does, with
  the members that are in the same address book. Groups kept on each member's card (CATEGORIES) work as before.
- A group card that names someone who is not found says how many.
- Contacts search ignores accents ("emile" finds Émile), and the search box filters a team's members too.

### Fixed
- A new group disappeared when the Contacts view was reloaded before anyone was added to it.
- After a search, the contacts list sometimes kept rows that no longer matched, or showed a contact twice, when names
  started with letters that sort together (such as E and É).
