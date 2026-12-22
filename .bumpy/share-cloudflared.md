---
"@saeris/terrarium": minor
---

The Vite plugin can share the dev server with someone on another device: `terrarium({ share: true })`, or, once the option is there, the terminal's `s`, `i`, `n`, `a` and `d` shortcuts beside Vite's own, open a cloudflared quick tunnel for each of its addresses and print an invitation link, and whoever opens it gives a name if they like and waits until you admit them. cloudflared isn't downloaded: install it first. Anyone you let in reaches the whole sandbox and the project's source through the dev server, and Cloudflare can read the traffic, so invite only people you'd give the source to.
