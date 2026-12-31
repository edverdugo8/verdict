Add rate limiting to the login route.

- Allow 5 attempts per minute per IP address.
- Return HTTP 429 with a Retry-After header.
- Add a test.
