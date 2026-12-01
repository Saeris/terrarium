---
"@saeris/terrarium": minor
---

Bluesky's image CDN, answered from the sandbox's PDSes. Apps show avatars, banners and pictures from `cdn.bsky.app/img/<preset>/plain/<did>/<cid>@<format>`, which can't serve a blob only the sandbox has, so every picture was broken. The sandbox now owns `cdn.bsky.app` and answers those addresses with the blob from the PDS of the account with that DID, as it was uploaded: not resized or converted, so it comes in the format it was uploaded in, with that type, whatever preset and format the address names. A picture of anyone the sandbox doesn't have is a 404, rather than one from the network.
