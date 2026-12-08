### Fixed

- The headless WebRTC bridge now applies backpressure when sending: it waits for the data channel to drain below 1 MiB and fails after 60 s instead of growing the buffer without bound.
- A resumed peer no longer recreates a healthy connection: on peer-ready with resumed, the bridge re-keys the connection and keeps the existing peer.
- Signal messages are handled one at a time with a 30 s deadline, and a failing message closes only its own peer instead of the whole Signal socket. A late or duplicate ICE candidate is ignored.
- The host hello now asks the account to drain the home (goAway), reconnect attempts reset only once the host is ready, the reconnect delay jitters, and rate-limited or 1008 closes hold reconnects for 60 s.
- A denied permission no longer ends the host connection, while a busy host does; closing a host now reports the host itself as disconnected.
- TURN credentials are renewed every 45 minutes and fresh ICE servers reach every live connection, and a Signal socket that never answers ready closes and reconnects after 30 s.
- A remote host that cannot publish at boot now retries with backoff until it succeeds, including when the account signs in later.

### Added

- The headless gates now typecheck the headless host, so a missing import can no longer reach the device unnoticed.
