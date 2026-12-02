# Security policy

Remetra moves money, so we take reports seriously and appreciate responsible disclosure.

## Status

The project is in early development and **has not been audited**. Do not rely on it to protect funds you cannot afford to lose.

## Reporting a vulnerability

Please report privately through GitHub: **[Report a vulnerability](https://github.com/remetraelysium/remetra/security/advisories/new)**.

Do not open a public issue or pull request for a suspected vulnerability.

A useful report includes:

- what an attacker can do and what they need to do it;
- the affected file, function or endpoint, and the commit you tested;
- steps or a script that reproduces the problem.

We will acknowledge a report as quickly as we can, keep you updated while we investigate, and credit you in the fix unless you prefer otherwise.

## Scope

In scope: anything that lets someone forge or replay a signed request, alter a settlement or a payout, claim funds that are not theirs, or read data that metering promises not to collect.

Out of scope: issues that require an already-compromised machine or key, and denial of service through sheer request volume.
