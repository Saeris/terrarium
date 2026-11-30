---
"@saeris/terrarium": patch
---

`LexiconDocument` takes a lexicon as it comes to hand, with no cast. It asked for `lexicon` as the literal `1` and carried an index signature, so `publishLexicons` and an account's `lexicons` in the Vite plugin refused a lexicon imported from its JSON file or written as a plain object, where `lexicon` is a number, which is how the README's own example has it, and one typed by a library's interface, such as Valicon's `LexiconDoc`. What's published is still checked when it's published: a `lexicon` that isn't 1 is refused then.
