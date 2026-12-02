# Contributing to Remetra

Thanks for taking the time to contribute.

## Ground rules

- **Open an issue first** for anything larger than a small fix, so the approach can be agreed before you write code.
- **Keep the core dependency-free.** The protocol primitives and settlement core use only Node.js built-ins. A new runtime dependency needs a strong reason.
- **Money is integer micro-dollars.** No floating-point arithmetic in anything that touches an amount.
- **Wire formats are a contract.** A change to a signed payload, a receipt, the royalty split or the payout tree must update [`docs/protocol.md`](docs/protocol.md) and the reference vector in the tests.

## Development

Requires Node.js 24 or newer.

```sh
npm test
```

Tests use the built-in `node:test` runner and live in [`test/`](test). Every change in behaviour should come with a test that fails without it.

## Pull requests

- Keep each pull request to one logical change.
- Describe what changed and how you tested it.
- Never commit keys, databases, or `.env` files. `.gitignore` covers the usual locations; please double-check your diff.

## Security

Please do not open public issues for vulnerabilities. See [`SECURITY.md`](SECURITY.md).

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
