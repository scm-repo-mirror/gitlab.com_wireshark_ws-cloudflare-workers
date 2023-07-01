// Cloudflare Worker for handling https://wiki.wireshark.org requests.
// Actual data is retrieved from GitLab.
//
// TODO:
// - redirections since GitLab does not support them:
//   https://gitlab.com/gitlab-org/gitlab/-/merge_requests/56392
//   https://gitlab.com/gitlab-org/gitlab/-/issues/30758
//   https://about.gitlab.com/direction/plan/knowledge/wiki/
//   https://gitlab.com/groups/gitlab-org/-/epics/3192
// - various enhancements, https://gitlab.com/wireshark/wireshark/-/issues/17820
// - handle Protocols/, https://gitlab.com/wireshark/wireshark/-/issues/17999
// - code block line numbers, https://gitlab.com/wireshark/wireshark/-/issues/17325
// - Redirect /FrontPage and /home to /?

import STYLE_CSS from "./style.css";

export default {
    async fetch(request, env, ctx) {
        if (!['GET', 'HEAD'].includes(request.method)) {
            return errorResponse(405, `Method Not Allowed`);
        }
        try {
            return await handleRequest(request, env);
        } catch (err) {
            console.error(`Error handling ${request.url}:`, err);
            return errorResponse(500, `Internal Server Error: ${err}`);
        }
    },
};

function errorResponse(statusCode, message) {
    return new Response(`${statusCode} ${message}\n`, {
        status: statusCode,
        headers: {
            'Content-Type': 'text/plain',
        },
    });
}

async function handleRequest(request, env) {
    const url = new URL(request.url);
    const urlPath = url.pathname;

    // We don't expect extensions such as "index.html", so avoid a request to
    // the backend for these. There are some special cases:
    // - favicon.ico - serve the one from www.
    // - style.css - serve a custom stylesheet.
    // - robots.txt - we don't have one, return 404.
    if (urlPath === '/favicon.ico') {
        return fetch('https://www.wireshark.org/favicon.ico', request);
    } else if (urlPath === '/robots.txt') {
        return handleRobotsRequest(request, env);
    } else if (urlPath === '/style.css') {
        return new Response(STYLE_CSS, {headers: {'Content-Type': 'text/css'}});
    } else if (urlPath.startsWith('/uploads/')) {
        // Temporary redirect large attachments instead of proxying it.
        return Response.redirect(`https://gitlab.com/wireshark/wireshark/-/wikis${urlPath}`);
    }

    // Assume wiki names have no period in them (e.g. "SampleCaptures"), and if
    // they do, assume it is followed by a number (e.g. "T.25"). This implicitly
    // refuses common file extensions like "robots.txt". One exception is
    // "mpeg_dump.lua", it appears to be linked from external documentation.
    // Also assume that names start with a letter, this also takes care of
    // automated scanners searching for ".git".
    // Examples of accepted names:
    // - T.25
    // - Development/Version-Info/3.4.4-Tshark-(Windows)
    // - Development/Trunk-1.10
    // - mpeg_dump.lua (the only one with a non-numeric part)
    // TODO should we redirect .md and drop the .md extension?
    if (['/', '/mpeg_dump.lua'].includes(urlPath) ||
        /^\/[a-z](?:[^.]*|.*\.[0-9][^.]*)$/i.test(urlPath)) {
        return handleWikiRequest(request, env);
    }

    return errorResponse(404, 'Page Not Found');
}

// handleRobotsRequest processes requests to robots.txt
async function handleRobotsRequest(request, env) {
    // Only allow the production site to be crawled.
    if (env.ENVIRONMENT === 'production') {
        return new Response(`User-agent: *\nAllow: /\n`);
    } else {
        return new Response(`User-agent: *\nDisallow: /\n`);
    }
}

async function handleWikiRequest(request, env) {
    // https://docs.gitlab.com/ee/api/wikis.html#get-a-wiki-page
    const slug = new URL(request.url).pathname.slice(1) || 'home';
    const backendUrl = `https://gitlab.com/api/v4/projects/wireshark%2fwireshark/wikis/${encodeURIComponent(slug)}?render_html=true`;
    const upstreamResponse = await fetch(backendUrl, {
        cf: {
            // Ensure the response is cached since the origin sends
            // "Cache-Control: max-age=0, private, must-revalidate"
            // We revalidate after the following number of seconds. See
            // https://developers.cloudflare.com/cache/concepts/cache-control/
            cacheTtl: 10,
        },
    });
    if (!upstreamResponse.ok) {
        console.log(`Upstream error: ${upstreamResponse.status}`, new Map(upstreamResponse.headers));
        if (upstreamResponse.status === 404) {
            return errorResponse(404, 'Not Found');
        } else {
            return errorResponse(500, `bad upstream: ${upstreamResponse.status}`);
        }
    }
    let info = await upstreamResponse.json();
    let content = info.content;
    content = await sanitizeWikiHTML(content);
    // Examples: title = "Trunk 1.0", slug = "Development/Trunk-1.0"
    let body = format_html_page(info.title, info.slug, content);
    // TODO Cache-Control and Etag
    let headers = {};
    for (const [name, value] of upstreamResponse.headers) {
        if (/^(?:(?:x-)?gitlab-|ratelimit-|x-runtime|x-request|etag)/i.test(name)) {
            headers[name] = value;
        }
    }
    headers['Content-Type'] = 'text/html';
    if (env.ENVIRONMENT !== 'production') {
        // Crawler hint: do not index this page or follow links.
        headers['X-Robots-Tag'] = 'none';
    }
    return new Response(body, {headers});
}

async function sanitizeWikiHTML(content) {
    class LinkRewriter {
        element(element) {
            let href = element.getAttribute('href');
            if (href) {
                href = href.replace(/^\/wireshark\/wireshark\/-\/wikis\//, '/');
                element.setAttribute('href', href);
            }
            let id = element.getAttribute('id');
            if (id) {
                id = id.replace(/^user-content-/, '');
                element.setAttribute('id', id);
            }
            // unused, remove waste.
            element.removeAttribute('data-canonical-src');
        }
    }
    class AttrRemover {
        element(element) {
            element.removeAttribute('data-sourcepos');
        }
    }

    // sanitize the response to make it less wasteful.
    content = content.replace(/&#x000A;/g, '\n');
    // We already have the full response text in memory, so we wrap it in a
    // Response. Alternatively, we can use on('body a') or similar.
    return new HTMLRewriter()
        .on('a', new LinkRewriter('href'))
        .on('*', new AttrRemover())
        .transform(new Response(content)).text();
}

const escapeHTML = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const format_html_page = (title, slug, body) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf8">
<meta name="viewport" content="width=device-width">
<title>${escapeHTML(title)} - Wireshark Wiki</title>
<link rel="stylesheet" href="https://unpkg.com/simpledotcss@2.2.1/simple.min.css" integrity="sha256-/Utme3wDNP8grTDde+CI/KC1HhcynvqIk4Ql6UtRS6o" crossorigin="anonymous" referrerpolicy="no-referrer">
<link rel="stylesheet" href="/style.css">
</head>
<body>
<header>
<h2>${escapeHTML(title)}</h2>
</header>
<main>
${body}
</main>
<footer>
<a href="https://wiki.wireshark.org/">Wireshark Wiki</a>
&bull;
<a href="https://gitlab.com/wireshark/wireshark/-/wikis/${encodeURIComponent(slug)}/history">Page history</a>
</footer>
</body>
</html>
`;
