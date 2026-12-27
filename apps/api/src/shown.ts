/**
 * Names, addresses, file names and subjects as they may be shown. Unicode has invisible characters that turn the direction
 * of the text after them, for mixing scripts; in a name someone else chose they can make its end look like its middle. The
 * letters themselves decide the direction of names in Hebrew or Arabic, so those read the same without them. Control
 * characters go too: a line break or a tab becomes a space.
 */
const TURNS = /[\u202a-\u202e\u2066-\u2069]/g, MARKS = /[\u200e\u200f\u061c]/g;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const base = (s: string) => s.replace(TURNS, "").replace(/[\t\n\r]/g, " ").replace(CONTROL, "");

/** A person's name, an address or a file name. (Joiners stay: Persian and Indic names and some emoji need them.) */
export const shownName = (s: string) => base(s).replace(MARKS, "");
/** A subject: a sentence rather than a name, so the single marks that place its punctuation stay. */
export const shownSubject = base;
