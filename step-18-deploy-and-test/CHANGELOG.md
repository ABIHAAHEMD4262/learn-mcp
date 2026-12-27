# Changelog

What customers and the team need to know about each release of the production server, newest first.
The number grows like this: **1.0.1** for a fix, **1.1.0** for something new, **2.0.0** when something a customer uses
goes away or changes its meaning.

## v1.0.1 (not released yet)

- Fixed: apps that check answers strictly refused every finished sales report, because the report named its currency
  and the tool's description of its answer did not.

## v1.0.0 (2026-12-27)

- The first production release, deployed by hand: 27 tools and 4 widgets, the same as step 17.
- Staging and production are separate. Each has its own data, sign-in and secrets.
