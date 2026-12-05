### Fixed
- Large address books, such as Nextcloud's "Accounts" book with a photo for each user, could not be read: the server took longer to build the whole book than the 20-second limit, and the error said "The connection closed". Cards are now listed first and fetched a batch at a time, and later only the new or changed ones are fetched. A request that runs out of time now says so.
- One address book that cannot be read no longer stops the others: its last copy is kept, and Settings shows the error next to it.
- Switching an address book on or off, or pressing Refresh, while contacts were being copied waited for that copy, which still used the old choice of books. A new copy now follows it.
- Settings counted every contact but said "with an address"; it now says "contacts".
