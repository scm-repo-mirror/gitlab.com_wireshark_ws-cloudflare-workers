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
// - Add last updated, https://gitlab.com/gitlab-org/gitlab/-/issues/24282
//
// SPDX-License-Identifier: MIT

// Note: this depends on a rule in wrangler.toml to mark it as text.
import STYLE_CSS from "./style.css";

export default {
    async fetch(request, env, ctx) {
        if (!['GET', 'HEAD'].includes(request.method)) {
            return errorResponse(405, `Method Not Allowed`);
        }
        try {
            return await handleRequest(request, env, ctx);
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

function pageNotFoundResponse(request) {
    let title = 'Wireshark Wiki';
    let content = 'The requested page does not exist. Go to the <a href="/">Main page</a>.';
    // TODO on the 404 page, suggest similarly looking pages
    let body = format_html_page(title, undefined, content);
    return new Response(body, {
        status: 404,
        headers: {
            'Content-Type': 'text/html',
        },
    });
}

const REDIRECTIONS = {
    '/FrontPage': '/',
    '/home': '/',
};

async function handleRequest(request, env, ctx) {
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
        return new Response(STYLE_CSS, {
            headers: {
                'Content-Type': 'text/css; charset=utf-8',
                'Cache-Control': 'max-age=86400',   // 1 day
            },
        });
    } else if (urlPath === '/TitleIndex') {
        return handleTitleIndexRequest(request, env, ctx);
    } else if (urlPath in REDIRECTIONS) {
        return Response.redirect(`${url.origin}${REDIRECTIONS[urlPath]}`);
    } else if (urlPath.startsWith('/uploads/')) {
        // Temporary redirect large attachments instead of proxying it.
        return Response.redirect(`https://gitlab.com/wireshark/wireshark/-/wikis${urlPath}`);
    } else if (urlPath.startsWith('/gollum/')) {
        // Legacy wiki, do not bother.
        return pageNotFoundResponse();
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
        return handleWikiRequest(request, env, ctx);
    }

    return pageNotFoundResponse(request);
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

function convertToCacheKey(url, request) {
    const cacheUrl = new URL(url);
    // Rewrite the cache key hostname to allow modification of caching options
    // for domains that are not ours.
    // TODO investigate if we can use other dummy hostnames.
    cacheUrl.hostname = new URL(request.url).hostname;
    return new Request(cacheUrl.toString());
}

async function fetchWikiCache(backendUrl, request, env, ctx) {
    // Use separate cache namespace to avoid conflicts with fetch (cache.default).
    const cache = await caches.open('gitlab-wikis');
    const cacheKey = convertToCacheKey(backendUrl, request);

    let response = await cache.match(cacheKey);
    if (!response) {
        response = await fetch(backendUrl);
        response = new Response(response.body, response);
        // The GitLab API prevents caching by default, override this.
        // Make sure that Set-Cookie: _cfuvid (for Rate Limiting) is dropped,
        // otherwise the resource won't be cached.
        response.headers.set('cache-control', 's-maxage=600, private=Set-Cookie');
        console.log(`Upstream response: ${response.status}`, JSON.stringify([...response.headers]));
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
    }
    let headers = {};
    for (const [name, value] of response.headers) {
        // Note: for some reason, while ratelimit headers are present for
        // external requests, they do not appear for requests from Workers.
        if (/^(?:(?:x-)?gitlab-|ratelimit-|x-runtime|x-request|(etag|cf-cache-status|age)$)/i.test(name)) {
            headers[name] = value;
        }
    }
    headers['Content-Type'] = 'text/html';
    if (env.ENVIRONMENT !== 'production') {
        // Crawler hint: do not index this page or follow links.
        headers['X-Robots-Tag'] = 'none';
    }
    return [response, headers];
}

function formatPageTitle(pageInfo) {
    // Examples:
    // - title "Trunk 1.0", slug "Development/Trunk-1.0",
    //   change to "Development/Trunk 1.0"
    // - title "Support_library_version_tracking",
    //   slug "Development/Support_library_version_tracking", unchanged.
    // - title "String handling in dissectors",
    //   slug "Development/String-handling-in-dissectors",
    //   change to "Development/String handling in dissectors".
    let prefix = pageInfo.slug.match(/^.+\//) || '';
    return prefix + pageInfo.title;
}

async function handleTitleIndexRequest(request, env, ctx) {
    const backendUrl = 'https://gitlab.com/api/v4/projects/wireshark%2fwireshark/wikis';
    const [upstreamResponse, responseHeaders] = await fetchWikiCache(backendUrl, request, env, ctx);
    if (!upstreamResponse.ok) {
        console.log(`Upstream error: ${upstreamResponse.status}`, new Map(upstreamResponse.headers));
        return errorResponse(500, `bad upstream: ${upstreamResponse.status}`);
    }
    if (isNotModified(request, upstreamResponse.headers)) {
        return new Response(null, {status: 304, headers: responseHeaders});
    }
    let info = await upstreamResponse.json();
    let pages = info.filter((page) => !page.slug.startsWith('uploads/'));
    let content = 'This is an index of all pages in this Wiki.\n<ul>\n';
    pages.forEach((page) => {
        content += `<li><a href="/${escapeHTML(page.slug)}">${escapeHTML(formatPageTitle(page))}</a>\n`;
    });
    content += '</ul>\n';
    let body = format_html_page('Title Index', undefined, content);
    return new Response(body, {
        headers: {
            ...responseHeaders,
            'Content-Type': 'text/html',
        },
    });
}

async function handleWikiRequest(request, env, ctx) {
    // https://docs.gitlab.com/ee/api/wikis.html#get-a-wiki-page
    const slug = new URL(request.url).pathname.slice(1) || 'home';
    const backendUrl = `https://gitlab.com/api/v4/projects/wireshark%2fwireshark/wikis/${encodeURIComponent(slug)}?render_html=true`;
    const [upstreamResponse, responseHeaders] = await fetchWikiCache(backendUrl, request, env, ctx);
    if (!upstreamResponse.ok) {
        console.log(`Upstream error: ${upstreamResponse.status}`, new Map(upstreamResponse.headers));
        if (upstreamResponse.status === 404) {
            return pageNotFoundResponse(request);
        } else {
            return errorResponse(500, `bad upstream: ${upstreamResponse.status}`);
        }
    }
    if (isNotModified(request, upstreamResponse.headers)) {
        return new Response(null, {status: 304, headers: responseHeaders});
    }
    let info = await upstreamResponse.json();
    let content = info.content;
    content = await sanitizeWikiHTML(content);
    let body = format_html_page(formatPageTitle(info), info.slug, content);
    return new Response(body, {headers: responseHeaders});
}

// isNotModified returns true if the request was conditional, and the response
// indicates that the resource has not been changed.
function isNotModified(request, responseHeaders) {
    // Is this a "safe" method?
    if (!['GET', 'HEAD'].includes(request.method)) {
        return false;
    }
    // Ideally we have a Last-Modified response header for comparing against the
    // If-Modified-Since header. Since we lack one, we do not check it.
    let ifNoneMatch = request.headers.get('if-none-match');
    let etag = responseHeaders.get('Etag');
    return etag && etag === ifNoneMatch;
}

async function sanitizeWikiHTML(content) {
    class LinkRewriter {
        element(element) {
            let href = element.getAttribute('href');
            if (href) {
                // Normally GitLab generates relative URLs with
                // /wireshark/wireshark/-/wikis/, but some people copy and
                // create absolute URLs. These should be fixed in the wiki
                // source, but we can quickly patch them up here as well.
                href = href.replace(/^(https:\/\/gitlab\.com)?\/wireshark\/wireshark\/(-\/)?wikis\//, '/');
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
    class ImgRewriter {
        element(element) {
            let src = element.getAttribute('data-src');
            if (src) {
                src = src.replace(/^\/wireshark\/wireshark\/-\/wikis\//, '/');
                element.setAttribute('src', src);
                element.removeAttribute('data-src');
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
        .on('a', new LinkRewriter())
        .on('img', new ImgRewriter())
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
<div class="logo">
<a href="/"><img alt="Wireshark logo" src="https://www.wireshark.org/assets/img/wireshark-logo.png"></a>
</div>
<h1>${escapeHTML(title)}</h1>
</header>
<main>
${body}
</main>
<footer>
<a href="/">Wireshark Wiki</a>${!slug?'':`
&bull;
<a href="https://gitlab.com/wireshark/wireshark/-/wikis/${encodeURIComponent(slug)}/history">Page history</a>`}
</footer>
</body>
</html>
`;
