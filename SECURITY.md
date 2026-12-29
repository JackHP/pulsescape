# Security

Pulsescape is made for one person's own PC, phone and home network. It has no
login, and it is not built to face the internet.

## What to know before running it

- **Anyone on the same network can open its pages** while the server runs: the
  live view, past recordings and any 3D face scan. Use it on a network you
  trust, stop it when you are done, and never forward its port.
- **The certificate.** `pulsescape cert` uses mkcert to create a certificate
  authority on your PC, and you tell your phone to trust it. The private part is
  `rootCA-key.pem`, in the folder that `mkcert -CAROOT` prints. Whoever has that
  file could pretend to be any website to your devices. Never copy, share or
  commit it.
- **To undo it:** run `mkcert -uninstall` on the PC, and on the iPhone delete
  the profile under Settings > General > VPN & Device Management.
- `pulsescape cert --serve-ca` hands out only the public certificate, over
  plain HTTP, until you press Ctrl+C.

## Reporting a problem

Please report security problems privately, with **Report a vulnerability** on
this repository's **Security** tab, not in a public issue. Never include
recordings, scans, certificates or pictures of anyone.
