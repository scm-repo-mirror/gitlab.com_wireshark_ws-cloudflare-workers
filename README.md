# Cloudflare Workers for wireshark.org

This repository contains [Cloudflare Workers](https://woerkers.dev/) for
Wireshark websites.

## Development and deployment

Install the wrangler utility. To start a local development server:

    wrangler dev

then go to http://localhost:8787/

To deploy (this requires access to the Wireshark organization on Cloudflare):

    wrangler publish
