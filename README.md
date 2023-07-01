# Cloudflare Workers for wireshark.org

This repository contains [Cloudflare Workers](https://workers.dev/) for
Wireshark websites.

Subdirectories:

 * `wiki-worker` - Wireshark wiki proxying to GitLab.

   * Production: <https://wiki.wireshark.org/>
   * Staging: <https://wiki-staging.wireshark-foundation.workers.dev/>

## Pre-requisites:

Local deployment, or deployment requires the following software:

 * [Node.js](https://nodejs.org/)
 * [NPM](https://docs.npmjs.com/downloading-and-installing-node-js-and-npm)
   (usually included with Node.js)
 * [Wrangler](https://developers.cloudflare.com/workers/wrangler/install-and-update/) - install globally with `npm install -g wrangler`

## Development

To start a local development server, enter a subdirectory and run
`npm run start` or simply:

    wrangler dev

then go to http://localhost:8787/

## Deployment

Deploying requires access to the Wireshark organization on Cloudflare.

To deploy to staging:

    npm run deploy:staging

To deploy to production:

    npm run deploy:production
