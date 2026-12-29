// 通用转码阅读器 — Cloudflare Worker 单文件版
// 功能：粘贴任意小说章节、书籍目录或文章页地址，自动提取正文、
//       去掉广告/导航；章节分页自动合并整章（按标题核对，不会误合并
//       下一章）；「上一章 / 目录 / 下一章」也走本 Worker，可连续看。
//       支持 UTF-8 / GBK 等常见编码的站点。
// 限制：需要登录、付费订阅、验证码或靠 JS 动态加载正文的页面抓不到。
// 书源：首页可导入阅读（Legado）书源合集链接或 JSON 文件，选源搜索、
//       看目录、读正文；选择器/JSONPath/简单 JS 规则的源可用，
//       需要网页登录或 Java 加密的源只能部分支持（导入时有标注）。
// 用法：
//   https://你的worker域名/?url=https://example.com/book/1/100.html
//   https://你的worker域名/https://example.com/book/1/100.html
// 部署：Cloudflare 控制台 Workers & Pages -> 创建 Worker -> 编辑代码，
//       全选粘贴本文件 -> 部署。或用 wrangler deploy。
// 可选：在 Worker 的「设置 -> 变量」里加一个 TOKEN 变量，
//       之后访问需带 ?token=你的口令，防止别人白嫖你的 Worker。
//       口令输对一次后会存 Cookie，之后点历史记录不用再输。
// 首页记最近 5 条阅读记录，并记住每章读到的位置，重开自动恢复。

const MAX_PAGES = 12; // 一章最多合并的分页数，防止死循环
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// 正文里常见的广告/水印行，命中整行丢弃
const JUNK_PATTERNS = [
  /请收藏|收藏本站|唯一网址|手机(版|阅读|用户)|天才一秒记住|一秒记住/,
  /^(笔趣阁|最新章节列表?|最新网址|备用网址)/,
  /^(上一章|下一章|上一页|下一页|目录|返回目录|章节目录|首页)$/,
  /^(加入书签|投推荐票|推荐票|月票|打赏|订阅|求订阅|求月票)/,
];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const token = (env && env.TOKEN) || "";

    // 解析目标章节地址：?url= 参数，或路径直拼 /https://...
    let target = url.searchParams.get("url") || "";
    if (!target) {
      const path = decodeURIComponent(url.pathname.slice(1));
      if (/^https?:\/\//i.test(path)) target = path + url.search;
    }

    const cookies = parseCookies(request);

    globalThis.__env = env;
    // 账号 / 同步 API
    if (url.pathname.startsWith("/api/auth/") || url.pathname === "/api/sync") {
      return handleAuthApi(request, url, env, cookies);
    }
    // 书源 API
    if (url.pathname.startsWith("/api/sources/")) {
      return handleSourceApi(request, url, token, cookies);
    }

    const prefs = {
      fs: clampFs(parseInt(cookies.fs, 10)),
      dark: cookies.dark === "1",
    };
    const history = parseHistory(cookies.hist);
    // 口令验证通过一次后存 HttpOnly Cookie，之后点历史记录、换一章
    // 都不用再输口令；没验证过的访客在首页看不到口令本身。
    const authed = !token || url.searchParams.get("token") === token || cookies.auth === token;

    // 清空历史记录
    if (url.searchParams.get("clear") === "1") {
      return new Response(null, {
        status: 302,
        headers: {
          location: "/",
          "set-cookie": "hist=; Path=/; Max-Age=0; SameSite=Lax",
        },
      });
    }

    if (!target) return htmlResponse(homePage(token, prefs, history, authed));

    if (token && !authed) {
      return htmlResponse(messagePage("需要口令", "请在地址后面加上 ?token=你的口令"), 401);
    }

    let targetUrl;
    try {
      targetUrl = new URL(target);
    } catch {
      return htmlResponse(messagePage("地址不对", "无法解析这个网址：" + escapeHtml(target)), 400);
    }
    if (!/^https?:$/.test(targetUrl.protocol) || isPrivateHost(targetUrl.hostname)) {
      return htmlResponse(messagePage("地址不允许", "只支持公开的 http/https 网页地址。"), 400);
    }
    if (targetUrl.hostname === url.hostname) {
      return htmlResponse(messagePage("地址不对", "不能把 Worker 自己的地址再喂给它。"), 400);
    }

    try {
      const chapter = await fetchChapter(targetUrl.href);
      // 目录页：渲染章节列表，不记入阅读历史
      if (chapter.type === "toc") {
        const headers = {};
        if (token) {
          headers["set-cookie"] =
            "auth=" + encodeURIComponent(token) +
            "; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly";
        }
        return htmlResponse(tocPage(chapter, token, prefs), 200, headers);
      }
      // 历史记录存 Cookie（只留最近 5 条），首页服务端直接渲染，
      // 不依赖 localStorage，换浏览器模式/清缓存也不容易丢。
      const oldEntry = history.find((h) => h.u === chapter.source);
      const newHistory = [
        // r = 上次读到的位置（占全文比例），重开这一章时恢复
        { t: chapter.title.slice(0, 40), u: chapter.source, r: oldEntry ? oldEntry.r || 0 : 0 },
        ...history.filter((h) => h.u !== chapter.source),
      ].slice(0, 5);
      const setCookies = [
        "hist=" + encodeURIComponent(JSON.stringify(newHistory)) +
          "; Path=/; Max-Age=31536000; SameSite=Lax",
      ];
      if (token) {
        setCookies.push(
          "auth=" + encodeURIComponent(token) +
            "; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly"
        );
      }
      return htmlResponse(readerPage(chapter, token, prefs, newHistory), 200, {
        "set-cookie": setCookies,
      });
    } catch (err) {
      return htmlResponse(
        messagePage(
          "抓取失败",
          escapeHtml(String(err && err.message ? err.message : err)) +
            `<br><br><a href="${escapeAttr(targetUrl.href)}">打开原网页</a>`
        ),
        502
      );
    }
  },
};

// ---------- 抓取并合并分页 ----------

async function fetchChapter(startUrl) {
  const visited = new Set();
  const paragraphs = [];
  let title = "";
  let prevChapter = "";
  let nextChapter = "";
  let toc = "";
  let pages = 0;

  let pageUrl = startUrl;
  let page = parseChapterPage(await fetchHtml(pageUrl), pageUrl);
  visited.add(pageUrl);

  // 目录页：章节链接很多、正文很少时，按目录渲染
  if (page.chapterLinks.length >= 15 && page.paragraphs.join("").length < page.chapterLinks.length * 40) {
    return {
      type: "toc",
      title: page.title || "书籍目录",
      chapterLinks: page.chapterLinks,
      source: startUrl,
    };
  }

  while (page && pages < MAX_PAGES) {
    pages++;
    if (!title && page.title) title = page.title;
    if (!prevChapter && page.prevChapter) prevChapter = page.prevChapter;
    if (page.nextChapter) nextChapter = page.nextChapter;
    if (!toc && page.toc) toc = page.toc;

    for (const p of page.paragraphs) {
      // 去掉分页交界处可能重复的段落
      if (paragraphs.length && paragraphs[paragraphs.length - 1] === p) continue;
      paragraphs.push(p);
    }

    // 找下一分页：优先「下一页」；没有时也探一下「下一章」——
    // 有些站把章节的下半部分也标成「下一章」。
    // 是否合并按下页标题核对：同章标题才合并，不同就是真下一章，停。
    const candidate = page.nextPage || page.nextChapter || "";
    if (!candidate || visited.has(candidate)) break;
    if (candidate === page.nextPage) warmPagination(candidate);

    let next;
    try {
      next = parseChapterPage(await fetchHtml(candidate), candidate);
    } catch {
      break; // 探页失败不影响已抓到的正文
    }
    // 合并判断：章节号不同的一定不合并（防「下一页」其实是下一章）；
    // 同章标题、网址分页规律、明确标「下一页」且标题相近/缺失的合并。
    const numA = chapterNumber(title);
    const numB = chapterNumber(next.title);
    const sameChapter =
      !(numA && numB && numA !== numB) &&
      (sameChapterTitle(title, next.title) ||
        isPaginationUrl(pageUrl, candidate) ||
        (numA && numA === numB) ||
        (page.nextPageExplicit &&
          candidate === page.nextPage &&
          (!next.title || titleSimilarity(title, next.title) >= 0.4)));
    if (!sameChapter) {
      if (!nextChapter) nextChapter = candidate;
      break;
    }
    visited.add(candidate);
    pageUrl = candidate;
    page = next;
  }

  if (!paragraphs.length) {
    throw new Error("没能从这个页面提取到正文，可能不是章节页，或站点需要登录/验证。");
  }
  return { title: title || "未命名章节", paragraphs, prevChapter, nextChapter, toc, pages, source: startUrl };
}

// 标题核对：去掉括号备注、页码后缀后比较，判断是不是同一章的分页
function normalizeTitle(t) {
  return (t || "")
    .replace(/[（(][^）)]*[）)]/g, "")
    .replace(/[-_·\s]*第?\d+\s*页\s*$/g, "")
    .replace(/[\s　]+/g, "")
    .trim();
}

function sameChapterTitle(a, b) {
  const x = normalizeTitle(a);
  const y = normalizeTitle(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length < y.length ? [x, y] : [y, x];
  return short.length >= 6 && long.includes(short);
}

// 网址分页规律：333333.html -> 333333-2.html / _2 / ?page=2 等
function isPaginationUrl(a, b) {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    if (ua.hostname !== ub.hostname) return false;
    const stem = (p) => p.replace(/[-_]\d+(\.html?)?$/i, "$1");
    if (stem(ua.pathname) === stem(ub.pathname) && ua.pathname !== ub.pathname) return true;
    if (ua.pathname === ub.pathname) {
      const pa = new URLSearchParams(ua.search);
      const pb = new URLSearchParams(ub.search);
      pa.delete("page");
      pb.delete("page");
      return pa.toString() === pb.toString() && ua.search !== ub.search;
    }
    return false;
  } catch {
    return false;
  }
}

const htmlCache = new Map(); // url -> {promise, ts}
async function fetchHtml(pageUrl) {
  const hit = htmlCache.get(pageUrl);
  if (hit && Date.now() - hit.ts < 10 * 60 * 1000) return hit.promise;
  const promise = fetchRawText(pageUrl, {
    headers: { "Referer": new URL(pageUrl).origin + "/" },
  });
  htmlCache.set(pageUrl, { promise, ts: Date.now() });
  if (htmlCache.size > 200) htmlCache.delete(htmlCache.keys().next().value);
  promise.catch(() => htmlCache.delete(pageUrl));
  return promise;
}

// 下一页地址带页码规律时（-2.html / _2.html / ?page=2），
// 把后面几页并行预热进缓存，合并时不用一页页等
function guessPageUrls(nextUrl) {
  const out = [];
  try {
    const u = new URL(nextUrl);
    const m = u.pathname.match(/([-_])(\d+)(\.\w+)$/) || u.search.match(/([?&]page=)(\d+)/);
    if (!m) return out;
    const start = parseInt(m[2], 10);
    if (!(start >= 2 && start <= 20)) return out;
    for (let n = start + 1; n <= Math.min(start + 6, MAX_PAGES); n++) {
      out.push(m[0].startsWith("?") || m[0].startsWith("&")
        ? nextUrl.replace(m[0], m[1] + n)
        : nextUrl.replace(m[0], m[1] + n + m[3]));
    }
  } catch {}
  return out;
}
function warmPagination(nextUrl) {
  for (const g of guessPageUrls(nextUrl)) fetchHtml(g).catch(() => {});
}

async function fetchRawText(pageUrl, opts) {
  const res = await fetch(pageUrl, {
    method: opts.method || "GET",
    headers: {
      "User-Agent": UA,
      "Accept": "text/html,application/xhtml+xml,application/json",
      "Accept-Language": "zh-CN,zh;q=0.9",
      ...(opts.headers || {}),
    },
    body: opts.body,
    redirect: "follow",
    signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout
      ? AbortSignal.timeout(15000) : undefined,
  });
  if (!res.ok) throw new Error(`原站返回 HTTP ${res.status}：${pageUrl}`);
  return decodeResponseText(res, opts.charset);
}

async function decodeResponseText(res, forceCharset) {
  const buf = await res.arrayBuffer();
  if (buf.byteLength > 16 * 1024 * 1024) throw new Error("原页面太大了，无法处理");
  // 先按响应头 charset 解码，没有就嗅探 meta，都没有默认 UTF-8（兼容 GBK 站）
  let charset = forceCharset || "";
  const ct = res.headers.get("content-type") || "";
  const m = ct.match(/charset=([\w-]+)/i);
  if (!charset && m) charset = m[1];
  if (!charset) {
    const head = new TextDecoder("latin1").decode(buf.slice(0, 4096));
    const mm = head.match(/<meta[^>]+charset=["']?([\w-]+)/i);
    if (mm) charset = mm[1];
  }
  try {
    return new TextDecoder(charset || "utf-8").decode(buf);
  } catch {
    return new TextDecoder("utf-8").decode(buf);
  }
}

// ---------- 解析单页 ----------

function parseChapterPage(html, pageUrl) {
  const links = extractLinks(html, pageUrl);
  const findLink = (re) => {
    const hit = links.find((l) => re.test(l.text));
    return hit ? hit.href : "";
  };

  // 标题：h1 > og:title > <title> 第一段
  let title = "";
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1) title = cleanText(stripTags(h1[1]));
  if (!title) {
    const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
    if (og) title = cleanText(og[1]);
  }
  if (!title) {
    const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (t) title = cleanText(stripTags(t[1])).split(/[-_|]/)[0].trim();
  }

  // 章节链接（目录页识别用）：同站、文字像「第X章/节/回」
  const host = new URL(pageUrl).hostname;
  const seen = new Set();
  const chapterLinks = [];
  for (const l of links) {
    if (seen.has(l.href)) continue;
    if (new URL(l.href).hostname !== host) continue;
    if (/第\s*[\d一二三四五六七八九十百千零两]+\s*[章节回]/.test(l.text)) {
      seen.add(l.href);
      chapterLinks.push(l);
    }
  }

  // 正文提取，两条路线取更靠谱的一条：
  // A) 容器评分：找 id/class 像正文容器的 div/article 等，按段落质量打分
  // B) 范围切片：h1 之后、底部章节导航之前（得奇这类站适用）
  const fromContainer = extractFromContainer(html, title);
  const fromSlice = extractFromSlice(html, title);
  const containerChars = fromContainer.join("").length;
  const sliceChars = fromSlice.join("").length;
  const paragraphs =
    containerChars >= 100 && containerChars >= sliceChars * 0.4
      ? fromContainer
      : fromSlice;

  const nextPage = findNextPageLink(links, pageUrl, html);
  return {
    title,
    paragraphs,
    chapterLinks,
    prevChapter: findLink(/上一章|上一节|上一回|前一章/),
    nextChapter: findLink(/下一章|下一节|下一回|后一章/),
    nextPage: nextPage.href,
    nextPageExplicit: nextPage.explicit,
    toc: findLink(/^(目录|章节目录|返回目录|书目|章节列表)$/),
  };
}

// 下一页链接的各种写法：【下一页】、下一页»、本章未完点击下一页、
// 继续阅读、Next、rel=next、纯数字分页 1 2 3（没有「下一页」字样）
function findNextPageLink(links, pageUrl, html) {
  const norm = (t) => t.replace(/[\s【】《》<>»›→·|（）()]/g, "");
  const explicit = links.find((l) => {
    const t = norm(l.text);
    if (/下一章|下一节|下一回/.test(t)) return false;
    return /下一页|下一頁|下页|下頁|本章未完|继续阅读/.test(t) ||
      /^next(page)?$/i.test(t);
  });
  if (explicit) return { href: explicit.href, explicit: true };

  const relNext = html.match(/<link[^>]+rel=["']next["'][^>]+href=["']([^"']+)["']/i) ||
    html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']next["']/i);
  if (relNext) {
    try {
      return { href: new URL(relNext[1], pageUrl).href, explicit: true };
    } catch {}
  }

  // 数字分页：当前页码从网址推断，找下一号且网址规律一致的链接
  const currentNum = pageNumberOf(pageUrl);
  const numbered = links
    .filter((l) => /^\d{1,3}$/.test(l.text.trim()))
    .map((l) => ({ n: Number(l.text.trim()), href: l.href }));
  const candidate = numbered.find(
    (l) => l.n === currentNum + 1 && isPaginationUrl(pageUrl, l.href)
  );
  if (candidate && numbered.length >= 2) return { href: candidate.href, explicit: false };
  return { href: "", explicit: false };
}

function pageNumberOf(url) {
  try {
    const u = new URL(url);
    const q = u.searchParams.get("page");
    if (q && /^\d+$/.test(q)) return Number(q);
    const m = u.pathname.match(/[-_](\d+)(\.html?)?$/i);
    if (m) return Number(m[1]);
    return 1;
  } catch {
    return 1;
  }
}

// 章节号：第938章 / 第九百三十八章 -> 938
function chapterNumber(title) {
  const m = String(title || "").match(/第\s*([\d一二三四五六七八九十百千零两]+)\s*[章节回]/);
  if (!m) return null;
  if (/^\d+$/.test(m[1])) return Number(m[1]);
  const digits = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const units = { 十: 10, 百: 100, 千: 1000 };
  let total = 0;
  let current = 0;
  for (const ch of m[1]) {
    if (ch in digits) current = digits[ch];
    else if (ch in units) {
      total += (current || 1) * units[ch];
      current = 0;
    }
  }
  return total + current || null;
}

function titleSimilarity(a, b) {
  const x = normalizeTitle(a);
  const y = normalizeTitle(b);
  if (!x || !y) return 0;
  const bigrams = (s) => {
    const set = new Set();
    for (let i = 0; i + 1 < s.length; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const bx = bigrams(x);
  const by = bigrams(y);
  if (!bx.size || !by.size) return x === y ? 1 : 0;
  let hit = 0;
  for (const g of bx) if (by.has(g)) hit++;
  return hit / Math.min(bx.size, by.size);
}

function isTitlePara(p, title) {
  const s = String(p || "").trim();
  if (!s || s.length > 80) return false;
  if (/内容衔接/.test(s)) return true;
  const norm = (x) => String(x || "").replace(/[\s\u3000]+/g, "").replace(/[（(].*?[）)]/g, "");
  const a = norm(s), b = norm(title);
  return !!a && !!b && (a === b || b.startsWith(a) || a.startsWith(b));
}

function filterParagraphs(paragraphs, title) {
  return paragraphs.filter((p, i) => {
    if (i === 0 && isTitlePara(p, title)) return false;
    if (p === title) return false; // 正文首行常与标题重复
    // 广告/水印行一般很短；长段落里偶然出现这些词不误删
    if (p.length < 80 && JUNK_PATTERNS.some((re) => re.test(p))) return false;
    return true;
  });
}

// 路线 B：h1 之后、「上一章/上一页」导航链接之前
function extractFromSlice(html, title) {
  let start = 0;
  const h1End = html.search(/<\/h1>/i);
  if (h1End >= 0) start = h1End + "</h1>".length;

  let end = html.length;
  // 只匹配文字里带「上一章/上一页」的那个链接本身，不跨过其他 </a>，
  // 免得正文里先出现一个普通链接时把正文提前截断。
  const navRe = /<a\b[^>]*>(?:(?!<\/a>)[\s\S])*?(?:上一章|上一页|上一节)(?:(?!<\/a>)[\s\S])*?<\/a>/i;
  const navMatch = html.slice(start).match(navRe);
  if (navMatch) end = start + navMatch.index;
  // 没有章节导航的文章页：在侧栏/页脚/推荐区之前截断
  const tailRe = /<(aside|footer)\b|猜你喜欢|相关推荐|热门推荐/i;
  const tailMatch = html.slice(start, end).match(tailRe);
  if (tailMatch) end = start + tailMatch.index;

  return filterParagraphs(htmlToParagraphs(html.slice(start, end)), title);
}

// 路线 A：容器评分。笔趣阁类 #content、博客类 article/.post-content 等都靠这个。
const GOOD_ID = /^(content|chaptercontent|chapter-content|htmlcontent|txtcontent|novelcontent|readcontent|articlecontent|booktext|zoom|text|txt)$/i;
const GOOD_WORD = /(chapter|content|article|novel|read|txt|text|post|entry|book)/i;
const BAD_WORD = /(ad|banner|nav|footer|header|sidebar|side|recommend|comment|share|menu|popup|related|links|toolbar|breadcrumb)/i;

function extractFromContainer(html, title) {
  const openRe = /<(div|article|section|main|td)\b([^>]*)>/gi;
  let best = null;
  let m;
  let count = 0;
  while ((m = openRe.exec(html)) !== null && count < 300) {
    count++;
    const attrs = m[2] || "";
    const idM = attrs.match(/\bid\s*=\s*["']([^"']*)["']/i);
    const classM = attrs.match(/\bclass\s*=\s*["']([^"']*)["']/i);
    const id = idM ? idM[1] : "";
    const cls = classM ? classM[1] : "";
    const name = id + " " + cls;
    if (!GOOD_WORD.test(name) && m[1].toLowerCase() !== "article" && m[1].toLowerCase() !== "main") continue;
    if (BAD_WORD.test(name)) continue;

    const inner = extractBalanced(html, openRe.lastIndex, m[1].toLowerCase());
    if (!inner || inner.length < 200) continue;

    const paragraphs = filterParagraphs(htmlToParagraphs(inner), title);
    const chars = paragraphs.join("").length;
    if (chars < 200) continue;
    // 链接密度太高的是导航/列表，不是正文
    const linkCount = (inner.match(/<a\b/gi) || []).length;
    if (linkCount > 30) continue;
    const longParas = paragraphs.filter((p) => p.length >= 20);
    let score = longParas.reduce((s, p) => s + Math.sqrt(p.length), 0);
    if (GOOD_ID.test(id)) score *= 2;
    else if (GOOD_WORD.test(name)) score *= 1.3;
    score /= 1 + linkCount * 0.15;

    if (!best || score > best.score) best = { score, paragraphs };
  }
  return best ? best.paragraphs : [];
}

// 从 start 处按同名标签嵌套深度截取元素内部 HTML
function extractBalanced(html, start, tag) {
  const re = new RegExp("<(/?)" + tag + "\\b[^>]*>", "gi");
  re.lastIndex = start;
  let depth = 1;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m[0].endsWith("/>")) continue;
    depth += m[1] ? -1 : 1;
    if (depth === 0) return html.slice(start, m.index);
  }
  return html.slice(start);
}

function extractLinks(html, base) {
  const links = [];
  const re = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const rawHref = (m[1] || m[2] || m[3] || "").trim().replace(/&amp;/gi, "&");
    if (!rawHref || rawHref.startsWith("javascript:") || rawHref.startsWith("#")) continue;
    const text = cleanText(stripTags(m[4]));
    if (!text) continue;
    try {
      links.push({ text, href: new URL(rawHref, base).href });
    } catch {
      /* 忽略坏链接 */
    }
  }
  return links;
}

function htmlToParagraphs(html) {
  let s = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|iframe|ins|form|select|button|noscript|svg)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<(p|div|li)[^>]*>/gi, "\n");
  s = stripTags(s);
  return s
    .split(/\n+/)
    .map((line) => cleanText(line))
    .filter(Boolean);
}

function stripTags(s) {
  return s.replace(/<[^>]+>/g, "");
}

function cleanText(s) {
  return decodeEntities(s)
    .replace(/[\u3000\t ]+/g, " ")
    .trim();
}

function decodeEntities(s) {
  return s
    .replace(/&nbsp;?/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&ldquo;/gi, "“")
    .replace(/&rdquo;/gi, "”")
    .replace(/&lsquo;/gi, "‘")
    .replace(/&rsquo;/gi, "’")
    .replace(/&hellip;/gi, "…")
    .replace(/&mdash;/gi, "—")
    .replace(/&middot;/gi, "·")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeCodePoint(parseInt(d, 10)));
}

function safeCodePoint(n) {
  try {
    return String.fromCodePoint(n);
  } catch {
    return "";
  }
}

function isPrivateHost(host) {
  host = host.toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return true;
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
  }
  if (host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80")) return true;
  return false;
}


// ---------- 账号与同步（KV） ----------
async function sha256Hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function hashPassword(salt, password) {
  let h = salt + ":" + password;
  for (let i = 0; i < 2000; i++) h = await sha256Hex(h);
  return h;
}
function randomHex(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sessionUser(env, cookies) {
  const kv = env && env.NOVEL_KV;
  if (!kv || !cookies.session) return "";
  return (await kv.get("session:" + cookies.session)) || "";
}
async function handleAuthApi(request, url, env, cookies) {
  const kv = env && env.NOVEL_KV;
  if (!kv) return jsonResponse({ error: "还没绑定 KV 存储，账号功能不可用" }, 503);
  let body = {};
  if (request.method === "POST") {
    try { body = await request.json(); } catch {}
  }
  try {
    if (url.pathname === "/api/auth/register" || url.pathname === "/api/auth/login") {
      const name = String(body.username || "").trim();
      const password = String(body.password || "");
      if (!/^[\w\u4e00-\u9fa5-]{2,32}$/.test(name)) throw new Error("用户名 2-32 位，字母数字中文下划线");
      if (password.length < 6) throw new Error("密码至少 6 位");
      const existing = await kv.get("user:" + name, "json");
      if (url.pathname.endsWith("register")) {
        if (existing) throw new Error("这个用户名已被注册");
        const salt = randomHex(16);
        await kv.put("user:" + name, JSON.stringify({ salt, hash: await hashPassword(salt, password), createdAt: Date.now() }));
      } else {
        if (!existing) throw new Error("账号不存在，先注册");
        if ((await hashPassword(existing.salt, password)) !== existing.hash) throw new Error("密码不对");
      }
      const session = randomHex(32);
      await kv.put("session:" + session, name, { expirationTtl: 90 * 24 * 3600 });
      return new Response(JSON.stringify({ ok: true, username: name }), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "set-cookie": "session=" + session + "; Path=/; Max-Age=" + 90 * 24 * 3600 + "; SameSite=Lax; HttpOnly",
        },
      });
    }
    if (url.pathname === "/api/auth/logout") {
      if (cookies.session) await kv.delete("session:" + cookies.session);
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json", "set-cookie": "session=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly" },
      });
    }
    const user = await sessionUser(env, cookies);
    if (url.pathname === "/api/auth/me") return jsonResponse({ username: user || null });
    if (url.pathname === "/api/sync") {
      if (!user) return jsonResponse({ error: "先登录" }, 401);
      if (request.method === "GET") {
        const data = await kv.get("data:" + user, "json");
        return jsonResponse({ username: user, data: data || null });
      }
      const data = {
        bookmarks: Array.isArray(body.bookmarks) ? body.bookmarks.slice(0, 200) : [],
        history: Array.isArray(body.history) ? body.history.slice(0, 20) : [],
        sourceImport: body.sourceImport || null,
        updatedAt: Date.now(),
      };
      await kv.put("data:" + user, JSON.stringify(data));
      return jsonResponse({ ok: true, updatedAt: data.updatedAt });
    }
    return jsonResponse({ error: "未知接口" }, 404);
  } catch (err) {
    return jsonResponse({ error: String(err && err.message ? err.message : err) }, 400);
  }
}

// ---------- 书源（Legado / 阅读格式）支持 ----------
// 导入书源合集链接或 JSON，支持选择器 / JSONPath / XPath(基础) /
// 简单 @js 规则的书源搜索、目录、正文。需要网页登录、WebView、
// Java Packages 加密的源只能部分支持，导入时会标注兼容等级。
// 注意：书源里的 JS 会在你的 Worker 里执行，只导入可信来源，
// 并务必设置 TOKEN 口令。

const collectionStore = new Map(); // collectionId -> sources 数组

async function storeCollection(id, sources) {
  collectionStore.set(id, sources);
  try {
    const kv = globalThis.__env && globalThis.__env.NOVEL_KV;
    if (kv) await kv.put("collection:" + id, JSON.stringify(sources));
  } catch {}
  try {
    if (typeof caches !== "undefined" && caches.default) {
      await caches.default.put(
        "https://collection.local/" + id,
        new Response(JSON.stringify(sources), {
          headers: { "content-type": "application/json", "cache-control": "max-age=604800" },
        })
      );
    }
  } catch {}
}

async function loadCollection(id) {
  // 内存优先：合集 JSON 很大，每次请求都读 KV+解析是书源模式变慢的主因
  if (collectionStore.has(id)) return collectionStore.get(id);
  try {
    const kv = globalThis.__env && globalThis.__env.NOVEL_KV;
    if (kv) {
      const raw = await kv.get("collection:" + id);
      if (raw) { const s = JSON.parse(raw); collectionStore.set(id, s); return s; }
    }
  } catch {}
  try {
    if (typeof caches !== "undefined" && caches.default) {
      const hit = await caches.default.match("https://collection.local/" + id);
      if (hit) {
        const sources = await hit.json();
        collectionStore.set(id, sources);
        return sources;
      }
    }
  } catch {}
  return null;
}

function classifySource(s) {
  const rules = JSON.stringify([s.searchUrl || "", s.ruleSearch || {}, s.ruleBookInfo || {}, s.ruleToc || {}, s.ruleContent || {}]);
  if ((s.bookSourceType || 0) !== 0) return { level: "不支持", reason: "非文本书源" };
  if (!s.searchUrl || !s.ruleSearch || !s.ruleSearch.bookList || !s.ruleContent || !s.ruleContent.content) {
    return { level: "不支持", reason: "信息/发现类书源，无搜索或正文规则" };
  }
  if (/webView|startBrowser|loginUrl/.test(rules) || (s.ruleContent && s.ruleContent.webJs)) {
    return { level: "部分", reason: "含网页登录/WebView，可能抓不到" };
  }
  if (/Packages\.|JavaImporter|java\.ajax|@xpath/.test(rules + (s.jsLib || ""))) {
    return { level: "部分", reason: "含 Java 桥接/加密规则，尽力兼容" };
  }
  if (/@js:|<js>/.test(rules) || s.jsLib) {
    return { level: "部分", reason: "含 JS 规则，Worker 解释器尽力兼容" };
  }
  return { level: "可用", reason: "" };
}

function sourceMeta(s, i) {
  const c = classifySource(s);
  return {
    index: i,
    name: s.bookSourceName || "未命名书源",
    url: s.bookSourceUrl || "",
    group: s.bookSourceGroup || "",
    level: c.level,
    reason: c.reason,
  };
}

async function handleSourceApi(request, url, token, cookies) {
  const authed = !token || url.searchParams.get("token") === token || cookies.auth === token;
  if (!authed) return jsonResponse({ error: "需要口令" }, 401);
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "请求格式不对" }, 400);
  }
  try {
    if (url.pathname === "/api/sources/import") {
      let text = body.json || "";
      if (!text && body.url) {
        if (!/^https?:\/\//i.test(body.url)) throw new Error("导入地址不对");
        text = await fetchRawText(body.url, {});
      }
      if (!text) throw new Error("没有可导入的内容");
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error("导入内容不是有效的书源 JSON");
      }
      const sources = Array.isArray(parsed) ? parsed : [parsed];
      const valid = sources.filter((s) => s && typeof s === "object" && s.bookSourceName);
      if (!valid.length) throw new Error("没找到书源（需要 bookSourceName 字段）");
      const id = md5Hex(body.url || text.slice(0, 200000));
      await storeCollection(id, valid);
      return jsonResponse({ collectionId: id, count: valid.length, sources: valid.map(sourceMeta) });
    }

    // 其余接口需要定位到一个书源
    let source = body.source || null;
    if (!source && body.collectionId != null && body.sourceIndex != null) {
      const sources = await loadCollection(body.collectionId);
      if (!sources) throw new Error("书源合集已过期，请重新导入");
      source = sources[body.sourceIndex];
    }
    if (!source) throw new Error("没有指定书源");
    const ctx = makeSourceCtx(source, body.cookies || "");

    if (url.pathname === "/api/sources/search") {
      const books = await sourceSearch(ctx, String(body.key || ""), body.page || 1);
      return jsonResponse({ books, cookies: ctx.cookies });
    }
    if (url.pathname === "/api/sources/book") {
      const book = await sourceBook(ctx, String(body.bookUrl || ""));
      return jsonResponse({ book, cookies: ctx.cookies });
    }
    if (url.pathname === "/api/sources/content") {
      const content = await sourceContent(ctx, String(body.chapterUrl || ""), {
        nextChapterUrl: String(body.nextChapterUrl || ""),
        chapterTitle: String(body.chapterTitle || ""),
      });
      return jsonResponse({ content, cookies: ctx.cookies });
    }
    return jsonResponse({ error: "未知接口" }, 404);
  } catch (err) {
    return jsonResponse({ error: String(err && err.message ? err.message : err) }, 502);
  }
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function makeSourceCtx(source, cookies) {
  return {
    source,
    cookies: cookies || "",
    vars: new Map(),
    cache: new Map(),
    headers: null,
  };
}

async function sourceHeaders(ctx) {
  if (ctx.headers) return ctx.headers;
  let h = {};
  const raw = ctx.source.header;
  if (raw) {
    try {
      if (typeof raw === "string" && (raw.includes("<js>") || raw.trim().startsWith("@js:"))) {
        const code = raw.replace(/<\/?js>/g, "").replace(/^\s*@js:/, "");
        const out = await runSourceJs(ctx, code, {});
        h = typeof out === "string" ? JSON.parse(out) : out || {};
      } else if (typeof raw === "string") {
        h = JSON.parse(raw);
      } else if (typeof raw === "object") {
        h = raw;
      }
    } catch {}
  }
  ctx.headers = h;
  return h;
}

const sourcePageCache = new Map();
// 抓取书源页面：处理 url,{method,body,headers,charset} 形式的地址
async function fetchSourcePage(ctx, rawUrl, vars) {
  const cacheKey = (ctx.source.bookSourceUrl || "") + "|" + String(rawUrl || "");
  const hit = sourcePageCache.get(cacheKey);
  if (hit && Date.now() - hit.ts < 10 * 60 * 1000) return hit.promise;
  const promise = fetchSourcePageInner(ctx, rawUrl, vars);
  sourcePageCache.set(cacheKey, { promise, ts: Date.now() });
  if (sourcePageCache.size > 200) sourcePageCache.delete(sourcePageCache.keys().next().value);
  promise.catch(() => sourcePageCache.delete(cacheKey));
  return promise;
}
async function fetchSourcePageInner(ctx, rawUrl, vars) {
  let { url, options } = splitUrlOptions(String(rawUrl || ""));
  url = await fillUrlTemplate(ctx, url, vars || {});
  if (!/^https?:\/\//i.test(url)) {
    const base = (vars && vars.baseUrl) || ctx.source.bookSourceUrl || "";
    url = new URL(url, base).href;
  }
  if (isPrivateHost(new URL(url).hostname)) throw new Error("地址不允许：" + url);
  const headers = { ...(await sourceHeaders(ctx)), ...(options.headers || {}) };
  if (ctx.cookies && !headers.Cookie && !headers.cookie) headers.Cookie = ctx.cookies;
  let body = options.body;
  if (body != null) body = await fillUrlTemplate(ctx, String(body), vars || {}, true);
  const res = await fetch(url, {
    method: options.method || (body != null ? "POST" : "GET"),
    headers: { "User-Agent": UA, "Accept-Language": "zh-CN,zh;q=0.9", ...headers },
    body: body != null ? body : undefined,
    redirect: "follow",
    signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout
      ? AbortSignal.timeout(12000) : undefined,
  });
  // 收集 Cookie，下次请求带上（回传浏览器保存）
  try {
    const setCookies = typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie")].filter(Boolean);
    for (const sc of setCookies) {
      const pair = sc.split(";")[0];
      const name = pair.split("=")[0].trim();
      const kept = ctx.cookies
        ? ctx.cookies.split("; ").filter((c) => c.split("=")[0].trim() !== name)
        : [];
      kept.push(pair.trim());
      ctx.cookies = kept.join("; ");
    }
  } catch {}
  if (!res.ok) throw new Error(`原站返回 HTTP ${res.status}：${url}`);
  const text = await decodeResponseText(res, options.charset);
  return { text, url: res.url || url };
}

function splitUrlOptions(raw) {
  const m = raw.match(/^([\s\S]*?),\s*(\{[\s\S]*\})\s*$/);
  if (m) {
    try {
      return { url: m[1].trim(), options: JSON.parse(m[2]) };
    } catch {}
  }
  return { url: raw.trim(), options: {} };
}

// {{key}} {{page}} {{$.book_id}} {{(page-1)*10}} 等模板
async function fillUrlTemplate(ctx, tpl, vars, isBody) {
  const parts = [];
  let last = 0;
  const re = /\{\{([\s\S]*?)\}\}/g;
  let m;
  while ((m = re.exec(tpl)) !== null) {
    parts.push(tpl.slice(last, m.index));
    const expr = m[1].trim();
    let value = "";
    if (expr === "key") value = vars.key || "";
    else if (expr === "page") value = String(vars.page || 1);
    else if (expr.startsWith("$")) value = String(jsonPathGet(vars.json, expr) ?? "");
    else {
      try {
        value = String(await runSourceJs(ctx, "return (" + expr + ");", vars) ?? "");
      } catch {
        value = "";
      }
    }
    parts.push(isBody || expr === "key" ? encodeURIComponent(value) : value);
    last = m.index + m[0].length;
  }
  parts.push(tpl.slice(last));
  return parts.join("");
}

async function sourceSearch(ctx, key, page) {
  const s = ctx.source;
  if (!s.searchUrl || !s.ruleSearch || !s.ruleSearch.bookList) {
    throw new Error("「" + (s.bookSourceName || "这个书源") +
      "」是信息/发现类书源，没有搜索规则，不能用来搜书。请在下拉框里换一个标「可用」或「部分」的书源");
  }
  let searchUrl = s.searchUrl;
  if (searchUrl.trim().startsWith("@js:") || searchUrl.includes("<js>")) {
    const code = searchUrl.replace(/<\/?js>/g, "").replace(/^\s*@js:/, "");
    searchUrl = String(await runSourceJs(ctx, code, { key, page }) || "");
    if (!searchUrl) throw new Error("书源搜索地址生成失败");
  }
  const { text, url } = await fetchSourcePage(ctx, searchUrl, {
    key, page, baseUrl: s.bookSourceUrl,
  });
  const input = makeRuleInput(text, url);
  const rule = s.ruleSearch || {};
  const items = await evalRuleList(ctx, input, rule.bookList);
  const books = [];
  for (const item of items.slice(0, 60)) {
    const book = {};
    for (const field of ["name", "author", "intro", "kind", "lastChapter", "wordCount"]) {
      book[field] = rule[field] ? cleanText(await evalRule(ctx, item, rule[field])) : "";
    }
    book.coverUrl = rule.coverUrl ? await evalRule(ctx, item, rule.coverUrl, { isUrl: true }) : "";
    book.bookUrl = rule.bookUrl ? await evalRule(ctx, item, rule.bookUrl, { isUrl: true }) : "";
    if (book.name && book.bookUrl) books.push(book);
  }
  return books;
}

async function sourceBook(ctx, bookUrl) {
  const s = ctx.source;
  const { text, url } = await fetchSourcePage(ctx, bookUrl, { baseUrl: s.bookSourceUrl });
  const input = makeRuleInput(text, url);
  const infoRule = s.ruleBookInfo || {};
  const info = {};
  for (const field of ["name", "author", "intro", "kind", "lastChapter", "wordCount"]) {
    info[field] = infoRule[field] ? cleanText(await evalRule(ctx, input, infoRule[field])) : "";
  }
  info.coverUrl = infoRule.coverUrl ? await evalRule(ctx, input, infoRule.coverUrl, { isUrl: true }) : "";

  let tocUrl = infoRule.tocUrl ? await evalRule(ctx, input, infoRule.tocUrl, { isUrl: true }) : "";
  let tocInput = input;
  if (tocUrl && tocUrl !== url) {
    const tocPage = await fetchSourcePage(ctx, tocUrl, { baseUrl: url });
    tocInput = makeRuleInput(tocPage.text, tocPage.url);
  }
  const tocRule = s.ruleToc || {};
  const chapters = [];
  const seen = new Set();
  let current = tocInput;
  for (let i = 0; i < 20; i++) {
    const items = await evalRuleList(ctx, current, tocRule.chapterList);
    for (const item of items) {
      const name = tocRule.chapterName ? cleanText(await evalRule(ctx, item, tocRule.chapterName)) : "";
      const chapterUrl = tocRule.chapterUrl ? await evalRule(ctx, item, tocRule.chapterUrl, { isUrl: true }) : "";
      if (name && chapterUrl && !seen.has(chapterUrl)) {
        seen.add(chapterUrl);
        chapters.push({ name, url: chapterUrl });
      }
    }
    if (!tocRule.nextTocUrl) break;
    const next = await evalRule(ctx, current, tocRule.nextTocUrl, { isUrl: true });
    if (!next || next === current.baseUrl || seen.has("toc:" + next)) break;
    seen.add("toc:" + next);
    const nextPage = await fetchSourcePage(ctx, next, { baseUrl: current.baseUrl });
    current = makeRuleInput(nextPage.text, nextPage.url);
  }
  if (!chapters.length) throw new Error("没能从这个书源拿到目录");
  return { ...info, bookUrl, chapters };
}

async function sourceContent(ctx, chapterUrl, opts = {}) {
  const s = ctx.source;
  const rule = s.ruleContent || {};
  if (!rule.content) throw new Error("这个书源没有正文规则");
  const paragraphs = [];
  const seen = new Set();
  const chapterNum = chapterNumber(opts.chapterTitle || "");
  let nextUrl = chapterUrl;
  let pages = 0;
  let lastPageText = "";
  let nav = {};
  let pageTitle = "";
  while (nextUrl && pages < MAX_PAGES && !seen.has(nextUrl)) {
    seen.add(nextUrl);
    const { text, url } = await fetchSourcePage(ctx, nextUrl, { baseUrl: s.bookSourceUrl });
    if (!text.trim().startsWith("{")) {
      const links = extractLinks(text, url);
      const pick = (re) => { const l = links.find((x) => re.test(x.text)); return l ? l.href : ""; };
      // 下一章链接常只在最后一页出现，逐页收集、后页覆盖
      nav.prev = pick(/上\s*一\s*章/) || nav.prev || "";
      nav.next = pick(/下\s*一\s*章/) || nav.next || "";
      nav.toc = pick(/目\s*录|目錄|书页|返回书/) || nav.toc || "";
      if (pages === 0) {
        const h1 = text.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
        pageTitle = h1 ? cleanText(stripTags(h1[1])) : "";
      }
    }
    const input = makeRuleInput(text, url);
    let content = await evalRule(ctx, input, rule.content, { rawHtml: true });
    if (rule.replaceRegex) {
      content = applyReplaceRule(String(content), rule.replaceRegex);
    }
    const pageParas = contentToParagraphs(content).filter(
      (p) => !(p.length < 80 && JUNK_PATTERNS.some((re) => re.test(p)))
    );
    // 合并进来的页面若开头是另一章的标题，说明「下一页」其实跳到了下一章，撤回并停
    if (pages > 0 && chapterNum) {
      const headNum = chapterNumber(pageParas.slice(0, 2).join(" "));
      if (headNum && headNum !== chapterNum) break;
    }
    const pageText = pageParas.join("");
    if (pages > 0 && pageText && pageText === lastPageText) break; // 内容重复，停
    lastPageText = pageText;
    for (const p of pageParas) {
      if (paragraphs.length && paragraphs[paragraphs.length - 1] === p) continue;
      paragraphs.push(p);
    }
    pages++;

    // 下一分页：优先书源规则；规则没写时用通用「下一页」识别兜底
    // （有些特殊站章节分页，但书源作者没写 nextContentUrl）
    let next = "";
    if (rule.nextContentUrl) {
      next = await evalRule(ctx, input, rule.nextContentUrl, { isUrl: true });
    }
    if (!next && input.json == null) {
      next = findNextPageLink(extractLinks(text, url), url, text).href;
    }
    if (!next || next === url || seen.has(next)) break;
    for (const g of guessPageUrls(next)) fetchSourcePage(ctx, g, { baseUrl: s.bookSourceUrl }).catch(() => {});
    // 目录里下一章的地址就是终点：分页走完后「下一页」常变成下一章
    if (opts.nextChapterUrl && next === opts.nextChapterUrl) break;
    nextUrl = next;
  }
  if (!paragraphs.length) throw new Error("没能提取到正文，这个书源可能需要登录或已失效");
  const cleaned = paragraphs.filter((p, i) => !(i === 0 && isTitlePara(p, pageTitle || opts.chapterTitle)));
  return { paragraphs: cleaned.length ? cleaned : paragraphs, pages, nav, title: pageTitle };
}

function contentToParagraphs(content) {
  const s = String(content || "");
  if (/<(p|br|div)[\s>]/i.test(s)) return htmlToParagraphs(s);
  return s.split(/\n+/).map((l) => cleanText(l)).filter(Boolean);
}

function makeRuleInput(text, baseUrl) {
  let json = null;
  const trimmed = String(text || "").trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { json = JSON.parse(trimmed); } catch {}
  }
  return { html: text, json, node: null, baseUrl, result: text };
}


// ---------- 规则求值 ----------

function applyReplaceRule(value, rule) {
  // ##regex##replacement（可多组），### 结尾表示只替换一次
  let s = String(value);
  let once = false;
  let r = rule;
  if (r.endsWith("###")) { once = true; r = r.slice(0, -3); }
  const parts = r.split("##").slice(1);
  for (let i = 0; i < parts.length; i += 2) {
    try {
      // ##regex 单独出现表示删除匹配内容
      s = s.replace(new RegExp(parts[i], once ? "" : "g"), parts[i + 1] ?? "");
    } catch {}
  }
  return s;
}

async function evalRule(ctx, input, rule, opts = {}) {
  if (!rule) return "";
  rule = String(rule).trim();
  if (!rule) return "";

  // JS 段：selector@js:code 或 selector<js>code</js> 或纯 @js:/<js>
  const jsMatch = rule.match(/^([\s\S]*?)(?:@js:|<js>)([\s\S]*?)(?:<\/js>)?$/);
  if (jsMatch && (rule.includes("@js:") || rule.includes("<js>"))) {
    const baseRule = jsMatch[1].trim();
    let result = input.result;
    if (baseRule) result = await evalRule(ctx, input, baseRule, opts);
    const out = await runSourceJs(ctx, jsMatch[2], {
      result, baseUrl: input.baseUrl, json: input.json,
    });
    return out == null ? "" : String(out);
  }

  // 替换规则 ##...##
  const hashIdx = rule.indexOf("##");
  if (hashIdx >= 0) {
    const main = rule.slice(0, hashIdx);
    const value = main ? await evalRule(ctx, input, main, opts) : String(input.result ?? "");
    return applyReplaceRule(value, rule.slice(hashIdx));
  }

  // || 备选，&& 拼接（JS 已在上面处理）
  if (rule.includes("||")) {
    for (const part of rule.split("||")) {
      const v = await evalRule(ctx, input, part.trim(), opts);
      if (v) return v;
    }
    return "";
  }
  if (rule.includes("&&")) {
    const values = [];
    for (const part of rule.split("&&")) {
      const v = await evalRule(ctx, input, part.trim(), opts);
      if (v) values.push(v);
    }
    return values.join(" ");
  }

  // URL 模板：https://...{{$.id}} 或 /path/{{key}}
  if (opts.isUrl && (rule.includes("{{") || /^https?:\/\//i.test(rule))) {
    const filled = await fillUrlTemplate(ctx, rule, { json: input.json ?? input.nodeJson, baseUrl: input.baseUrl });
    return resolveUrl(filled, input.baseUrl);
  }

  // JSONPath
  if (rule.startsWith("$")) {
    const data = input.json ?? input.nodeJson;
    const value = jsonPathGet(data, rule);
    const s = value == null ? "" : String(value);
    return opts.isUrl ? resolveUrl(s, input.baseUrl) : s;
  }

  // 纯属性：text / href / src（对列表项本身）
  if (/^(text|href|src|html|textNodes|ownText)$/.test(rule) && input.node) {
    const v = extractAttr(input, [input.node], rule, opts);
    return opts.isUrl ? resolveUrl(v, input.baseUrl) : v;
  }

  // 选择器链：step@step@attr
  const nodes = selectNodes(input, rule);
  if (!nodes.length) return "";
  const attr = selectorAttr(rule);
  const v = extractAttr(input, nodes, attr, opts);
  return opts.isUrl ? resolveUrl(v, input.baseUrl) : v;
}

async function evalRuleList(ctx, input, rule) {
  if (!rule) return [];
  rule = String(rule).trim();

  // JS 返回列表：<js>...</js>$.data.books 或纯 @js:
  const jsMatch = rule.match(/^(?:<js>([\s\S]*?)<\/js>|@js:([\s\S]*?))(\$[\s\S]*)?$/);
  if (jsMatch && (rule.includes("<js>") || rule.startsWith("@js:"))) {
    const out = await runSourceJs(ctx, jsMatch[1] || jsMatch[2], {
      result: input.result, baseUrl: input.baseUrl, json: input.json,
    });
    let data = out;
    if (typeof data === "string") {
      try { data = JSON.parse(data); } catch { return []; }
    }
    if (jsMatch[3]) data = jsonPathGet(data, jsMatch[3].trim());
    return wrapJsonItems(input, data);
  }

  if (rule.startsWith("$")) {
    return wrapJsonItems(input, jsonPathGet(input.json, rule));
  }

  // || 备选列表
  if (rule.includes("||")) {
    for (const part of rule.split("||")) {
      const list = await evalRuleList(ctx, input, part.trim());
      if (list.length) return list;
    }
    return [];
  }

  const nodes = selectNodes(input, rule);
  return nodes.map((node) => ({ ...input, node, result: nodeOuterHtml(input, node) }));
}

function wrapJsonItems(input, data) {
  if (data == null) return [];
  const arr = Array.isArray(data) ? data : [data];
  return arr.map((item) => ({
    ...input,
    json: item,
    nodeJson: item,
    node: null,
    result: typeof item === "string" ? item : JSON.stringify(item),
  }));
}

function resolveUrl(value, base) {
  const v = String(value || "").trim();
  if (!v) return "";
  try {
    return new URL(v, base).href;
  } catch {
    return v;
  }
}

const ATTR_NAMES = new Set([
  "text", "href", "src", "html", "textNodes", "ownText", "content", "title",
  "value", "alt", "data-src", "data-original",
]);

function selectorAttr(rule) {
  const parts = rule.split("@");
  const last = parts[parts.length - 1].trim();
  if (parts.length > 1 && (ATTR_NAMES.has(last) || /^data-[\w-]+$/.test(last))) return last;
  return "text";
}

function selectNodes(input, rule) {
  const parts = rule.split("@").map((p) => p.trim()).filter(Boolean);
  const last = parts[parts.length - 1];
  const steps = parts.length > 1 && (ATTR_NAMES.has(last) || /^data-[\w-]+$/.test(last))
    ? parts.slice(0, -1)
    : parts;
  if (!input.dom) input.dom = parseDom(input.html || "");
  let nodes = input.node ? [input.node] : [input.dom];
  for (const step of steps) {
    nodes = applySelectorStep(nodes, step);
    if (!nodes.length) break;
  }
  // 排除根节点本身
  return nodes.filter((n) => n.tag !== "#root");
}

function extractAttr(input, nodes, attr, opts) {
  const values = nodes.map((node) => {
    if (attr === "text") return cleanText(nodeText(node));
    if (attr === "ownText") return cleanText(nodeOwnText(node));
    if (attr === "textNodes") {
      return nodeTextNodes(node).map((t) => cleanText(t)).filter(Boolean).join("\n");
    }
    if (attr === "html") return nodeInnerHtml(input, node);
    return node.attrs[attr.toLowerCase()] || "";
  }).filter(Boolean);
  if (attr === "html" || attr === "textNodes" || attr === "text") return values.join("\n");
  return values.join(" ");
}

// 单步选择器：class.x.0 / id.x / tag.a.-1 / text.下一页 / children / CSS / XPath
function applySelectorStep(nodes, step) {
  let indexSpec = null;
  let s = step.trim();

  // 排除语法 li!0、p!0:-1
  const excl = s.match(/^(.*?)!(-?\d+)(?::(-?\d+))?$/);
  if (excl) {
    indexSpec = { exclude: [Number(excl[2]), excl[3] != null ? Number(excl[3]) : null] };
    s = excl[1];
  }
  // 范围 [0:3] 或单索引 [0]
  const bracket = s.match(/^(.*?)\[(-?\d+)(?::(-?\d*))?\]$/);
  if (bracket && !s.includes("=")) {
    indexSpec = bracket[3] != null
      ? { range: [Number(bracket[2]), bracket[3] === "" ? null : Number(bracket[3])] }
      : { index: Number(bracket[2]) };
    s = bracket[1];
  }

  let found = [];
  const legado = s.match(/^(class|id|tag|name|text|children)(?:\.(.+))?$/);
  if (legado && !s.startsWith(".")) {
    const kind = legado[1];
    let rest = legado[2] || "";
    // class.book.0 / tag.a.-1 尾部索引
    const tail = rest.match(/^(.*?)\.(-?\d+)$/);
    if (tail && kind !== "text") {
      if (!indexSpec) indexSpec = { index: Number(tail[2]) };
      rest = tail[1];
    }
    if (kind === "children") {
      found = nodes.flatMap((n) => n.children.filter((c) => c.tag));
    } else if (kind === "text") {
      found = nodes.flatMap((n) => descendants(n)).filter(
        (el) => el.tag === "a" || el.children.every((c) => !c.tag)
      ).filter((el) => cleanText(nodeText(el)).includes(rest));
      // 优先链接
      const linksOnly = found.filter((el) => el.tag === "a");
      if (linksOnly.length) found = linksOnly;
    } else if (kind === "class") {
      const classes = rest.split(/\s+/).filter(Boolean);
      found = nodes.flatMap((n) => descendants(n)).filter((el) =>
        classes.every((c) => (el.attrs.class || "").split(/\s+/).includes(c))
      );
    } else if (kind === "id") {
      found = nodes.flatMap((n) => descendants(n)).filter((el) => el.attrs.id === rest);
    } else if (kind === "name") {
      found = nodes.flatMap((n) => descendants(n)).filter((el) => el.attrs.name === rest);
    } else if (kind === "tag") {
      found = nodes.flatMap((n) => descendants(n)).filter((el) => el.tag === rest.toLowerCase());
    }
  } else if (s.startsWith("/") || s.startsWith("@xpath:")) {
    found = applyXpath(nodes, s.replace(/^@xpath:/, ""));
  } else {
    // CSS 选择器（.class / #id / tag / tag.class / [attr$=x] / 后代 / 子代 / 逗号）
    const css = s.replace(/^@?css:/, "");
    found = queryCss(nodes, css);
  }

  // 去重保序
  found = [...new Set(found)];
  if (!indexSpec) return found;
  if (indexSpec.index != null) {
    const i = indexSpec.index < 0 ? found.length + indexSpec.index : indexSpec.index;
    return found[i] ? [found[i]] : [];
  }
  if (indexSpec.range) {
    const [a, b] = indexSpec.range;
    return found.slice(a, b == null ? undefined : b < 0 ? found.length + b + 1 : b);
  }
  if (indexSpec.exclude) {
    const [a, b] = indexSpec.exclude;
    const drop = new Set();
    const norm = (i) => (i < 0 ? found.length + i : i);
    if (b == null) drop.add(norm(a));
    else for (let i = norm(a); i <= norm(b); i++) drop.add(i);
    return found.filter((_, i) => !drop.has(i));
  }
  return found;
}

function descendants(node) {
  const out = [];
  const walk = (n) => {
    for (const c of n.children || []) {
      if (c.tag) {
        out.push(c);
        walk(c);
      }
    }
  };
  walk(node);
  return out;
}

// CSS 子集
function queryCss(nodes, selector) {
  const groups = splitTopLevel(selector, ",");
  const out = [];
  for (const group of groups) {
    const steps = splitCombinators(group.trim());
    let current = nodes;
    for (const { combinator, compound } of steps) {
      const candidates = current.flatMap((n) =>
        combinator === ">" ? n.children.filter((c) => c.tag) : descendants(n)
      );
      current = candidates.filter((el) => matchCompound(el, compound));
      if (!current.length) break;
    }
    out.push(...current);
  }
  return [...new Set(out)];
}

function splitTopLevel(s, sep) {
  const parts = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "[") depth++;
    if (ch === "]") depth--;
    if (ch === sep && depth === 0) { parts.push(cur); cur = ""; }
    else cur += ch;
  }
  if (cur) parts.push(cur);
  return parts;
}

function splitCombinators(s) {
  const steps = [];
  let cur = "";
  let depth = 0;
  let combinator = " ";
  const push = () => {
    if (cur.trim()) steps.push({ combinator, compound: cur.trim() });
    cur = "";
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "[") depth++;
    if (ch === "]") depth--;
    if (depth === 0 && ch === ">") { push(); combinator = ">"; continue; }
    if (depth === 0 && /\s/.test(ch)) {
      if (cur.trim()) { push(); combinator = " "; }
      continue;
    }
    cur += ch;
  }
  push();
  return steps;
}

function matchCompound(el, compound) {
  let rest = compound;
  const tagM = rest.match(/^([a-zA-Z][\w-]*|\*)/);
  if (tagM) {
    if (tagM[1] !== "*" && el.tag !== tagM[1].toLowerCase()) return false;
    rest = rest.slice(tagM[0].length);
  }
  while (rest) {
    let m;
    if ((m = rest.match(/^\.([\w-]+)/))) {
      if (!(el.attrs.class || "").split(/\s+/).includes(m[1])) return false;
    } else if ((m = rest.match(/^#([\w-]+)/))) {
      if (el.attrs.id !== m[1]) return false;
    } else if ((m = rest.match(/^\[([\w-]+)(?:([~|^$*]?=)["']?([^"'\]]*)["']?)?\]/))) {
      const val = el.attrs[m[1].toLowerCase()];
      if (val == null) return false;
      if (m[2]) {
        const target = m[3];
        if (m[2] === "=" && val !== target) return false;
        if (m[2] === "$=" && !val.endsWith(target)) return false;
        if (m[2] === "^=" && !val.startsWith(target)) return false;
        if (m[2] === "*=" && !val.includes(target)) return false;
        if (m[2] === "~=" && !val.split(/\s+/).includes(target)) return false;
        if (m[2] === "|=" && !(val === target || val.startsWith(target + "-"))) return false;
      }
    } else if ((m = rest.match(/^:(containsOwn|contains)\(([^)]*)\)/))) {
      // jsoup 风格 :contains(下一页)，书源里很常见，必须真过滤
      const needle = m[2].trim().replace(/^["']|["']$/g, "");
      const hay = m[1] === "containsOwn" ? nodeOwnText(el) : nodeText(el);
      if (!cleanText(hay).includes(needle)) return false;
    } else if ((m = rest.match(/^:[\w-]+(?:\([^)]*\))?/))) {
      // 其他伪类忽略（:first-child 等不精确处理）
    } else {
      return false;
    }
    rest = rest.slice(m[0].length);
  }
  return true;
}

// XPath 基础子集：//tag、//tag[n]、//tag[@a='v']、/a/b/c、//a[contains(text(),'x')]
function applyXpath(nodes, xpath) {
  const steps = xpath.split(/(?=\/\/|\/)/).filter(Boolean);
  let current = nodes;
  for (const rawStep of steps) {
    const deep = rawStep.startsWith("//");
    const step = rawStep.replace(/^\/+/, "");
    const m = step.match(/^([\w*-]+)(?:\[(.+)\])?$/);
    if (!m) return [];
    const tag = m[1].toLowerCase();
    const pred = m[2] || "";
    let candidates = current.flatMap((n) =>
      deep ? descendants(n) : n.children.filter((c) => c.tag)
    ).filter((el) => tag === "*" || el.tag === tag);
    if (/^\d+$/.test(pred)) {
      const idx = Number(pred) - 1;
      candidates = candidates[idx] ? [candidates[idx]] : [];
    } else if (pred) {
      const attrM = pred.match(/^@([\w-]+)\s*=\s*["']([^"']*)["']$/);
      const containsM = pred.match(/^contains\(\s*(?:text\(\)|@([\w-]+))\s*,\s*["']([^"']*)["']\)$/);
      if (attrM) candidates = candidates.filter((el) => el.attrs[attrM[1].toLowerCase()] === attrM[2]);
      else if (containsM) {
        candidates = candidates.filter((el) =>
          containsM[1]
            ? (el.attrs[containsM[1].toLowerCase()] || "").includes(containsM[2])
            : cleanText(nodeText(el)).includes(containsM[2])
        );
      }
    }
    current = [...new Set(candidates)];
    if (!current.length) break;
  }
  return current;
}

// JSONPath 子集：$.a.b、$.a[*]、$.a[0]、$.a[*][*]、$..name
function jsonPathGet(data, path) {
  if (data == null) return null;
  let current = [data];
  const tokens = [];
  const re = /\.\.([\w-]+)|\.([\w-]+)|\[(\*|\d+)\]|\[['"]([^'"]+)['"]\]/g;
  let m;
  const rest = path.replace(/^\$/, "");
  while ((m = re.exec(rest)) !== null) {
    if (m[1]) tokens.push({ deep: m[1] });
    else if (m[2]) tokens.push({ key: m[2] });
    else if (m[3] === "*") tokens.push({ wild: true });
    else if (m[3] != null) tokens.push({ index: Number(m[3]) });
    else if (m[4]) tokens.push({ key: m[4] });
  }
  for (const token of tokens) {
    const next = [];
    for (const item of current) {
      if (item == null) continue;
      if (token.wild) {
        if (Array.isArray(item)) next.push(...item);
        else if (typeof item === "object") next.push(...Object.values(item));
      } else if (token.index != null) {
        if (Array.isArray(item) && item[token.index] != null) next.push(item[token.index]);
      } else if (token.deep) {
        const walk = (o) => {
          if (o && typeof o === "object") {
            if (token.deep in o) next.push(o[token.deep]);
            for (const v of Object.values(o)) walk(v);
          }
        };
        walk(item);
      } else if (typeof item === "object" && item[token.key] != null) {
        next.push(item[token.key]);
      }
    }
    current = next;
    if (!current.length) return null;
  }
  if (current.length === 1 && !Array.isArray(current[0])) return current[0];
  // 列表规则需要数组；标量规则取第一个
  return current.length === 1 ? current[0] : current;
}

// ---------- 轻量 DOM 解析 ----------

const VOID_TAGS = new Set(["br", "img", "hr", "input", "meta", "link", "area", "base", "col", "embed", "source", "track", "wbr"]);
const AUTO_CLOSE = { p: ["p"], li: ["li"], tr: ["tr"], td: ["td", "th"], th: ["td", "th"], dd: ["dd", "dt"], dt: ["dd", "dt"], option: ["option"] };

function parseDom(html) {
  const root = { tag: "#root", attrs: {}, children: [], parent: null, start: 0, innerStart: 0, innerEnd: html.length, end: html.length };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\/?[a-zA-Z][^>]*>|[^<]+/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const token = m[0];
    const top = stack[stack.length - 1];
    if (!token.startsWith("<")) {
      top.children.push({ text: token, parent: top });
      continue;
    }
    if (token.startsWith("<!--") || token.startsWith("<![")) continue;
    const closeM = token.match(/^<\/([a-zA-Z][\w-]*)/);
    if (closeM) {
      const tag = closeM[1].toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) {
          stack[i].innerEnd = m.index;
          stack[i].end = m.index + token.length;
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const openM = token.match(/^<([a-zA-Z][\w-]*)([\s\S]*?)(\/?)>$/);
    if (!openM) continue;
    const tag = openM[1].toLowerCase();
    const attrs = {};
    const attrRe = /([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    let am;
    while ((am = attrRe.exec(openM[2])) !== null) {
      attrs[am[1].toLowerCase()] = decodeEntities(am[2] ?? am[3] ?? am[4] ?? "");
    }
    if (AUTO_CLOSE[tag] && AUTO_CLOSE[tag].includes(top.tag)) {
      top.innerEnd = m.index;
      top.end = m.index;
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    const node = {
      tag, attrs, children: [], parent,
      start: m.index, innerStart: m.index + token.length,
      innerEnd: m.index + token.length, end: m.index + token.length,
    };
    parent.children.push(node);
    if (tag === "script" || tag === "style") {
      const closeIdx = html.toLowerCase().indexOf("</" + tag, re.lastIndex);
      if (closeIdx >= 0) {
        node.children.push({ text: html.slice(re.lastIndex, closeIdx), parent: node });
        node.innerEnd = closeIdx;
        const gt = html.indexOf(">", closeIdx);
        node.end = gt >= 0 ? gt + 1 : html.length;
        re.lastIndex = node.end;
      }
      continue;
    }
    if (!VOID_TAGS.has(tag) && openM[3] !== "/") stack.push(node);
  }
  return root;
}

function nodeText(node) {
  if (node.text != null) return decodeEntities(node.text);
  if (node.tag === "script" || node.tag === "style") return "";
  return (node.children || []).map(nodeText).join(" ");
}

function nodeOwnText(node) {
  return (node.children || []).filter((c) => c.text != null).map((c) => decodeEntities(c.text)).join(" ");
}

function nodeTextNodes(node) {
  const out = [];
  const walk = (n) => {
    if (n.text != null) { out.push(decodeEntities(n.text)); return; }
    if (n.tag === "script" || n.tag === "style") return;
    if (n.tag === "br") { out.push("\n"); return; }
    for (const c of n.children || []) walk(c);
    if (["p", "div", "li"].includes(n.tag)) out.push("\n");
  };
  walk(node);
  return out.join("").split("\n");
}

function nodeInnerHtml(input, node) {
  return (input.html || "").slice(node.innerStart, node.innerEnd);
}

function nodeOuterHtml(input, node) {
  return (input.html || "").slice(node.start, node.end);
}


// ---------- 书源 JS 规则执行（java 桥接子集） ----------

// ---------- 书源 JS 迷你解释器 ----------
// Cloudflare Workers 禁止 eval / new Function（Code generation from
// strings disallowed），书源的 @js 规则只能用解释器执行。
// 支持常见子集：变量/函数/箭头函数、if/for/while/try、模板字符串、
// 正则、数组对象方法回调、await java.ajax 等。类、生成器不支持。

function tokenizeJs(code) {
  const tokens = [];
  let i = 0;
  let prev = null;
  const push = (type, value) => {
    const t = { type, value };
    tokens.push(t);
    prev = t;
  };
  while (i < code.length) {
    const ch = code[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "/" && code[i + 1] === "/") {
      while (i < code.length && code[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end < 0 ? code.length : end + 2;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(code[i + 1] || ""))) {
      const m = code.slice(i).match(/^(0[xX][0-9a-fA-F]+|\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)/);
      push("num", Number(m[0]));
      i += m[0].length;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let s = "";
      while (j < code.length && code[j] !== ch) {
        if (code[j] === "\\") {
          const esc = code[j + 1];
          const map = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" };
          if (esc === "u") {
            if (code[j + 2] === "{") {
              const close = code.indexOf("}", j + 3);
              s += String.fromCodePoint(parseInt(code.slice(j + 3, close), 16));
              j = close + 1;
            } else {
              s += String.fromCharCode(parseInt(code.slice(j + 2, j + 6), 16));
              j += 6;
            }
          } else if (esc === "x") {
            s += String.fromCharCode(parseInt(code.slice(j + 2, j + 4), 16));
            j += 4;
          } else {
            s += map[esc] ?? esc;
            j += 2;
          }
        } else {
          s += code[j];
          j++;
        }
      }
      push("str", s);
      i = j + 1;
      continue;
    }
    if (ch === "`") {
      // 模板字符串：拆成文本段和 ${表达式} 段，表达式递归分词
      const parts = [];
      let j = i + 1;
      let text = "";
      while (j < code.length && code[j] !== "`") {
        if (code[j] === "\\") { text += code[j + 1] === "n" ? "\n" : code[j + 1]; j += 2; continue; }
        if (code[j] === "$" && code[j + 1] === "{") {
          parts.push({ text });
          text = "";
          let depth = 1;
          let k = j + 2;
          while (k < code.length && depth > 0) {
            if (code[k] === "{") depth++;
            if (code[k] === "}") depth--;
            k++;
          }
          parts.push({ expr: code.slice(j + 2, k - 1) });
          j = k;
          continue;
        }
        text += code[j];
        j++;
      }
      parts.push({ text });
      push("template", parts);
      i = j + 1;
      continue;
    }
    // 正则字面量：前一个 token 不是值时，/ 开头是正则
    const prevIsValue = prev && (
      prev.type === "num" || prev.type === "str" || prev.type === "template" ||
      prev.type === "regex" ||
      (prev.type === "ident" && !["return", "typeof", "case", "in", "of", "new", "delete", "void", "await", "yield"].includes(prev.value)) ||
      (prev.type === "punct" && [")", "]", "}", "++", "--"].includes(prev.value))
    );
    if (ch === "/" && !prevIsValue) {
      let j = i + 1;
      let inClass = false;
      while (j < code.length) {
        if (code[j] === "\\") { j += 2; continue; }
        if (code[j] === "[") inClass = true;
        if (code[j] === "]") inClass = false;
        if (code[j] === "/" && !inClass) break;
        if (code[j] === "\n") break;
        j++;
      }
      let flags = "";
      let k = j + 1;
      while (k < code.length && /[a-z]/.test(code[k])) flags += code[k++];
      push("regex", { pattern: code.slice(i + 1, j), flags });
      i = k;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const m = code.slice(i).match(/^[A-Za-z_$][\w$]*/);
      push("ident", m[0]);
      i += m[0].length;
      continue;
    }
    const three = code.slice(i, i + 3);
    const two = code.slice(i, i + 2);
    if (["===", "!==", "...", "**=", "<<=", ">>=", ">>>"].includes(three)) {
      push("punct", three);
      i += 3;
      continue;
    }
    if (["==", "!=", "<=", ">=", "&&", "||", "++", "--", "+=", "-=", "*=", "/=", "%=", "=>", "?.", "??", "**", "<<", ">>"].includes(two)) {
      push("punct", two);
      i += 2;
      continue;
    }
    push("punct", ch);
    i++;
  }
  tokens.push({ type: "eof", value: "" });
  return tokens;
}

class JsParser {
  constructor(code) {
    this.tokens = tokenizeJs(code);
    this.pos = 0;
  }
  peek() { return this.tokens[this.pos]; }
  next() { return this.tokens[this.pos++]; }
  is(value) {
    const t = this.peek();
    return (t.type === "punct" || t.type === "ident") && t.value === value;
  }
  eat(value) {
    if (this.is(value)) { this.pos++; return true; }
    return false;
  }
  expect(value) {
    if (!this.eat(value)) throw new Error("语法不支持：期望 " + value + "，实际 " + this.peek().value);
  }
  parseProgram() {
    const body = [];
    while (this.peek().type !== "eof") {
      if (this.eat(";")) continue;
      body.push(this.parseStatement());
    }
    return body;
  }
  parseBlock() {
    this.expect("{");
    const body = [];
    while (!this.is("}") && this.peek().type !== "eof") {
      if (this.eat(";")) continue;
      body.push(this.parseStatement());
    }
    this.expect("}");
    return { type: "block", body };
  }
  parseStatement() {
    const t = this.peek();
    if (t.type === "punct" && t.value === "{") return this.parseBlock();
    if (t.type === "ident") {
      if (["var", "let", "const"].includes(t.value)) return this.parseVarDecl();
      if (t.value === "function" || (t.value === "async" && this.tokens[this.pos + 1]?.value === "function")) {
        return this.parseFunction(true);
      }
      if (t.value === "if") {
        this.next();
        this.expect("(");
        const test = this.parseExpression();
        this.expect(")");
        const consequent = this.parseStatement();
        const alternate = this.eat("else") ? this.parseStatement() : null;
        return { type: "if", test, consequent, alternate };
      }
      if (t.value === "for") return this.parseFor();
      if (t.value === "while") {
        this.next();
        this.expect("(");
        const test = this.parseExpression();
        this.expect(")");
        return { type: "while", test, body: this.parseStatement() };
      }
      if (t.value === "do") {
        this.next();
        const body = this.parseStatement();
        this.expect("while");
        this.expect("(");
        const test = this.parseExpression();
        this.expect(")");
        this.eat(";");
        return { type: "do", test, body };
      }
      if (t.value === "return") {
        this.next();
        const arg = this.is(";") || this.is("}") || this.peek().type === "eof"
          ? null : this.parseExpression();
        this.eat(";");
        return { type: "return", arg };
      }
      if (t.value === "break" || t.value === "continue") {
        this.next();
        this.eat(";");
        return { type: t.value };
      }
      if (t.value === "throw") {
        this.next();
        const arg = this.parseExpression();
        this.eat(";");
        return { type: "throw", arg };
      }
      if (t.value === "try") {
        this.next();
        const block = this.parseBlock();
        let handler = null;
        let finalizer = null;
        if (this.eat("catch")) {
          let param = null;
          if (this.eat("(")) {
            param = this.next().value;
            this.expect(")");
          }
          handler = { param, body: this.parseBlock() };
        }
        if (this.eat("finally")) finalizer = this.parseBlock();
        return { type: "try", block, handler, finalizer };
      }
      if (t.value === "switch") {
        this.next();
        this.expect("(");
        const disc = this.parseExpression();
        this.expect(")");
        this.expect("{");
        const cases = [];
        while (!this.is("}")) {
          let test = null;
          if (this.eat("case")) test = this.parseExpression();
          else this.expect("default");
          this.expect(":");
          const body = [];
          while (!this.is("case") && !this.is("default") && !this.is("}")) {
            body.push(this.parseStatement());
          }
          cases.push({ test, body });
        }
        this.expect("}");
        return { type: "switch", disc, cases };
      }
      if (t.value === "class") throw new Error("语法不支持：class");
    }
    const expr = this.parseExpression();
    this.eat(";");
    return { type: "expr", expr };
  }
  parseVarDecl() {
    this.next();
    const decls = [];
    do {
      let id;
      if (this.is("{") || this.is("[")) id = this.parsePattern();
      else id = { type: "ident", name: this.next().value };
      const init = this.eat("=") ? this.parseAssignment() : null;
      decls.push({ id, init });
    } while (this.eat(","));
    this.eat(";");
    return { type: "var", decls };
  }
  parsePattern() {
    if (this.eat("{")) {
      const props = [];
      while (!this.is("}")) {
        const key = this.next().value;
        let value = { type: "ident", name: key };
        if (this.eat(":")) {
          value = this.is("{") || this.is("[")
            ? this.parsePattern()
            : { type: "ident", name: this.next().value };
        }
        const def = this.eat("=") ? this.parseAssignment() : null;
        props.push({ key, value, def });
        if (!this.eat(",")) break;
      }
      this.expect("}");
      return { type: "objPattern", props };
    }
    this.expect("[");
    const elems = [];
    while (!this.is("]")) {
      if (this.eat(",")) { elems.push(null); continue; }
      elems.push(this.is("{") || this.is("[")
        ? this.parsePattern()
        : { type: "ident", name: this.next().value });
      if (!this.eat(",")) break;
    }
    this.expect("]");
    return { type: "arrPattern", elems };
  }
  parseFor() {
    this.expect("for");
    this.expect("(");
    let init = null;
    if (!this.is(";")) {
      if (["var", "let", "const"].includes(this.peek().value)) {
        this.next();
        const id = this.is("{") || this.is("[")
          ? this.parsePattern()
          : { type: "ident", name: this.next().value };
        if (this.is("of") || this.is("in")) {
          const kind = this.next().value;
          const right = this.parseExpression();
          this.expect(")");
          return { type: "forInOf", kind, id, right, body: this.parseStatement() };
        }
        const first = { id, init: this.eat("=") ? this.parseAssignment() : null };
        const decls = [first];
        while (this.eat(",")) {
          const nid = { type: "ident", name: this.next().value };
          decls.push({ id: nid, init: this.eat("=") ? this.parseAssignment() : null });
        }
        init = { type: "var", decls };
      } else {
        init = { type: "expr", expr: this.parseExpression() };
        if (this.is("of") || this.is("in")) {
          const kind = this.next().value;
          const right = this.parseExpression();
          this.expect(")");
          return { type: "forInOf", kind, id: init.expr, right, body: this.parseStatement() };
        }
      }
    }
    this.expect(";");
    const test = this.is(";") ? null : this.parseExpression();
    this.expect(";");
    const update = this.is(")") ? null : this.parseExpression();
    this.expect(")");
    return { type: "for", init, test, update, body: this.parseStatement() };
  }
  parseFunction(isDecl) {
    this.eat("async");
    this.expect("function");
    this.eat("*");
    let name = null;
    if (this.peek().type === "ident") name = this.next().value;
    const params = this.parseParams();
    const body = this.parseBlock();
    return { type: isDecl ? "funcDecl" : "func", name, params, body };
  }
  parseParams() {
    this.expect("(");
    const params = [];
    while (!this.is(")")) {
      if (this.eat("...")) {
        params.push({ rest: this.next().value });
      } else if (this.is("{") || this.is("[")) {
        params.push({ pattern: this.parsePattern() });
      } else {
        const name = this.next().value;
        const def = this.eat("=") ? this.parseAssignment() : null;
        params.push({ name, def });
      }
      if (!this.eat(",")) break;
    }
    this.expect(")");
    return params;
  }
  parseExpression() {
    let expr = this.parseAssignment();
    while (this.eat(",")) {
      expr = { type: "seq", left: expr, right: this.parseAssignment() };
    }
    return expr;
  }
  parseAssignment() {
    // 箭头函数：x => ... 或 (a,b) => ...
    const save = this.pos;
    if (this.peek().type === "ident" && this.tokens[this.pos + 1]?.value === "=>") {
      const param = this.next().value;
      this.expect("=>");
      return { type: "func", name: null, params: [{ name: param }], body: this.parseArrowBody() };
    }
    if (this.is("(")) {
      try {
        const params = this.parseParams();
        if (this.eat("=>")) {
          return { type: "func", name: null, params, body: this.parseArrowBody() };
        }
      } catch {}
      this.pos = save;
    }
    const left = this.parseConditional();
    const op = this.peek();
    if (op.type === "punct" && ["=", "+=", "-=", "*=", "/=", "%=", "**="].includes(op.value)) {
      this.next();
      return { type: "assign", op: op.value, left, right: this.parseAssignment() };
    }
    return left;
  }
  parseArrowBody() {
    if (this.is("{")) return this.parseBlock();
    return { type: "block", body: [{ type: "return", arg: this.parseAssignment() }] };
  }
  parseConditional() {
    const test = this.parseBinary(0);
    if (this.eat("?")) {
      const consequent = this.parseAssignment();
      this.expect(":");
      const alternate = this.parseAssignment();
      return { type: "cond", test, consequent, alternate };
    }
    return test;
  }
  parseBinary(minPrec) {
    const PREC = {
      "??": 1, "||": 2, "&&": 3,
      "==": 4, "!=": 4, "===": 4, "!==": 4,
      "<": 5, ">": 5, "<=": 5, ">=": 5, "in": 5, "instanceof": 5,
      "<<": 6, ">>": 6, ">>>": 6,
      "+": 7, "-": 7, "*": 8, "/": 8, "%": 8, "**": 9,
    };
    let left = this.parseUnary();
    for (;;) {
      const t = this.peek();
      const prec = PREC[t.value];
      if (prec == null || prec < minPrec) break;
      this.next();
      const right = this.parseBinary(prec + 1);
      left = { type: "binary", op: t.value, left, right };
    }
    return left;
  }
  parseUnary() {
    const t = this.peek();
    if (t.type === "punct" && ["!", "-", "+", "~", "++", "--"].includes(t.value)) {
      this.next();
      return { type: "unary", op: t.value, arg: this.parseUnary() };
    }
    if (t.type === "ident" && ["typeof", "void", "delete", "await"].includes(t.value)) {
      this.next();
      return { type: "unary", op: t.value, arg: this.parseUnary() };
    }
    if (t.type === "ident" && t.value === "new") {
      this.next();
      const callee = this.parsePostfix();
      const args = this.is("(") ? this.parseArgs() : [];
      return this.parseCallTail({ type: "new", callee, args });
    }
    return this.parsePostfix();
  }
  parseArgs() {
    this.expect("(");
    const args = [];
    while (!this.is(")")) {
      if (this.eat("...")) args.push({ spread: this.parseAssignment() });
      else args.push(this.parseAssignment());
      if (!this.eat(",")) break;
    }
    this.expect(")");
    return args;
  }
  parsePostfix() {
    return this.parseCallTail(this.parsePrimary());
  }
  parseCallTail(expr) {
    for (;;) {
      if (this.eat(".")) {
        expr = { type: "member", object: expr, prop: this.next().value, computed: false };
      } else if (this.eat("?.")) {
        if (this.is("(")) expr = { type: "call", callee: expr, args: this.parseArgs(), optional: true };
        else expr = { type: "member", object: expr, prop: this.next().value, computed: false, optional: true };
      } else if (this.eat("[")) {
        const prop = this.parseExpression();
        this.expect("]");
        expr = { type: "member", object: expr, prop, computed: true };
      } else if (this.is("(")) {
        expr = { type: "call", callee: expr, args: this.parseArgs() };
      } else if (this.is("++") || this.is("--")) {
        expr = { type: "postfix", op: this.next().value, arg: expr };
      } else break;
    }
    return expr;
  }
  parsePrimary() {
    const t = this.next();
    if (t.type === "num" || t.type === "str") return { type: "lit", value: t.value };
    if (t.type === "regex") return { type: "regex", pattern: t.value.pattern, flags: t.value.flags };
    if (t.type === "template") {
      return {
        type: "template",
        parts: t.value.map((p) => p.text != null
          ? { text: p.text }
          : { expr: new JsParser(p.expr).parseExpression() }),
      };
    }
    if (t.type === "ident") {
      if (t.value === "true") return { type: "lit", value: true };
      if (t.value === "false") return { type: "lit", value: false };
      if (t.value === "null") return { type: "lit", value: null };
      if (t.value === "undefined") return { type: "lit", value: undefined };
      if (t.value === "this") return { type: "this" };
      if (t.value === "function" || (t.value === "async" && this.peek().value === "function")) {
        this.pos--;
        return this.parseFunction(false);
      }
      return { type: "ident", name: t.value };
    }
    if (t.value === "(") {
      const expr = this.parseExpression();
      this.expect(")");
      return expr;
    }
    if (t.value === "[") {
      const elems = [];
      while (!this.is("]")) {
        if (this.eat(",")) { elems.push(null); continue; }
        if (this.eat("...")) elems.push({ spread: this.parseAssignment() });
        else elems.push(this.parseAssignment());
        if (!this.eat(",")) break;
      }
      this.expect("]");
      return { type: "array", elems };
    }
    if (t.value === "{") {
      const props = [];
      while (!this.is("}")) {
        if (this.eat("...")) {
          props.push({ spread: this.parseAssignment() });
        } else {
          let key;
          let computed = false;
          if (this.eat("[")) {
            key = this.parseExpression();
            this.expect("]");
            computed = true;
          } else {
            key = String(this.next().value);
          }
          if (this.is("(")) {
            const params = this.parseParams();
            const body = this.parseBlock();
            props.push({ key, computed, value: { type: "func", name: key, params, body } });
          } else if (this.eat(":")) {
            props.push({ key, computed, value: this.parseAssignment() });
          } else {
            props.push({ key, computed, value: { type: "ident", name: key } });
          }
        }
        if (!this.eat(",")) break;
      }
      this.expect("}");
      return { type: "object", props };
    }
    throw new Error("语法不支持：" + t.value);
  }
}

class JsEnv {
  constructor(parent) {
    this.vars = new Map();
    this.parent = parent || null;
  }
  get(name) {
    if (this.vars.has(name)) return this.vars.get(name);
    if (this.parent) return this.parent.get(name);
    throw new ReferenceError(name + " 未定义");
  }
  set(name, value) {
    if (this.vars.has(name) || !this.parent) this.vars.set(name, value);
    else this.parent.set(name, value);
  }
  declare(name, value) {
    this.vars.set(name, value);
  }
}

const JS_RETURN = Symbol("return");
const JS_BREAK = Symbol("break");
const JS_CONTINUE = Symbol("continue");

class JsInterpreter {
  constructor(globals) {
    this.globalEnv = new JsEnv(null);
    for (const [k, v] of Object.entries(globals)) this.globalEnv.declare(k, v);
    this.steps = 0;
  }
  tick() {
    if (++this.steps > 3000000) throw new Error("书源 JS 执行步数超限");
  }
  async run(code) {
    const program = new JsParser(code).parseProgram();
    let last;
    for (const stmt of program) {
      const r = await this.exec(stmt, this.globalEnv, undefined);
      if (r && r[JS_RETURN]) return r.value;
      if (stmt.type === "expr") last = r;
    }
    return last;
  }
  async execBlock(block, env, thisVal) {
    const child = new JsEnv(env);
    let last;
    for (const stmt of block.body) {
      const r = await this.exec(stmt, child, thisVal);
      if (r && (r[JS_RETURN] || r[JS_BREAK] || r[JS_CONTINUE])) return r;
      last = r;
    }
    return last;
  }
  async exec(stmt, env, thisVal) {
    this.tick();
    switch (stmt.type) {
      case "block": return this.execBlock(stmt, env, thisVal);
      case "expr": return this.eval(stmt.expr, env, thisVal);
      case "var": {
        for (const decl of stmt.decls) {
          const value = decl.init ? await this.eval(decl.init, env, thisVal) : undefined;
          this.bindPattern(decl.id, value, env);
        }
        return undefined;
      }
      case "funcDecl": {
        env.declare(stmt.name, this.makeFunction(stmt, env));
        return undefined;
      }
      case "if": {
        const test = await this.eval(stmt.test, env, thisVal);
        if (test) return this.exec(stmt.consequent, env, thisVal);
        if (stmt.alternate) return this.exec(stmt.alternate, env, thisVal);
        return undefined;
      }
      case "while": {
        while (await this.eval(stmt.test, env, thisVal)) {
          this.tick();
          const r = await this.exec(stmt.body, env, thisVal);
          if (r && r[JS_RETURN]) return r;
          if (r && r[JS_BREAK]) break;
        }
        return undefined;
      }
      case "do": {
        do {
          this.tick();
          const r = await this.exec(stmt.body, env, thisVal);
          if (r && r[JS_RETURN]) return r;
          if (r && r[JS_BREAK]) break;
        } while (await this.eval(stmt.test, env, thisVal));
        return undefined;
      }
      case "for": {
        const loopEnv = new JsEnv(env);
        if (stmt.init) await this.exec(stmt.init, loopEnv, thisVal);
        while (!stmt.test || await this.eval(stmt.test, loopEnv, thisVal)) {
          this.tick();
          const r = await this.exec(stmt.body, loopEnv, thisVal);
          if (r && r[JS_RETURN]) return r;
          if (r && r[JS_BREAK]) break;
          if (stmt.update) await this.eval(stmt.update, loopEnv, thisVal);
        }
        return undefined;
      }
      case "forInOf": {
        const right = await this.eval(stmt.right, env, thisVal);
        const items = stmt.kind === "of"
          ? (right == null ? [] : [...right])
          : Object.keys(right || {});
        for (const item of items) {
          this.tick();
          const loopEnv = new JsEnv(env);
          this.bindPattern(stmt.id, item, loopEnv);
          const r = await this.exec(stmt.body, loopEnv, thisVal);
          if (r && r[JS_RETURN]) return r;
          if (r && r[JS_BREAK]) break;
        }
        return undefined;
      }
      case "return":
        return { [JS_RETURN]: true, value: stmt.arg ? await this.eval(stmt.arg, env, thisVal) : undefined };
      case "break": return { [JS_BREAK]: true };
      case "continue": return { [JS_CONTINUE]: true };
      case "throw": throw await this.eval(stmt.arg, env, thisVal);
      case "try": {
        try {
          const r = await this.execBlock(stmt.block, env, thisVal);
          if (r && r[JS_RETURN]) return r;
          return r;
        } catch (err) {
          if (!stmt.handler) throw err;
          const catchEnv = new JsEnv(env);
          if (stmt.handler.param) catchEnv.declare(stmt.handler.param, err);
          return this.execBlock(stmt.handler.body, catchEnv, thisVal);
        } finally {
          if (stmt.finalizer) await this.execBlock(stmt.finalizer, env, thisVal);
        }
      }
      case "switch": {
        const disc = await this.eval(stmt.disc, env, thisVal);
        let matched = false;
        for (const c of stmt.cases) {
          if (!matched && (c.test == null || await this.eval(c.test, env, thisVal) === disc)) matched = true;
          if (matched) {
            for (const s of c.body) {
              const r = await this.exec(s, env, thisVal);
              if (r && r[JS_RETURN]) return r;
              if (r && r[JS_BREAK]) return undefined;
            }
          }
        }
        return undefined;
      }
      default:
        throw new Error("语法不支持：" + stmt.type);
    }
  }
  bindPattern(pattern, value, env) {
    if (pattern.type === "ident") {
      env.declare(pattern.name, value);
    } else if (pattern.type === "objPattern") {
      for (const prop of pattern.props) {
        let v = value == null ? undefined : value[prop.key];
        if (v === undefined && prop.def) v = undefined;
        this.bindPattern(prop.value, v, env);
      }
    } else if (pattern.type === "arrPattern") {
      pattern.elems.forEach((el, i) => {
        if (el) this.bindPattern(el, value == null ? undefined : value[i], env);
      });
    }
  }
  makeFunction(node, env) {
    return { __jsFn: true, params: node.params, body: node.body, env, name: node.name };
  }
  async callValue(fn, thisVal, args) {
    if (fn && fn.__jsFn) {
      const env = new JsEnv(fn.env);
      for (let i = 0; i < fn.params.length; i++) {
        const param = fn.params[i];
        if (param.rest) {
          env.declare(param.rest, args.slice(i));
        } else if (param.pattern) {
          this.bindPattern(param.pattern, args[i], env);
        } else {
          let v = args[i];
          if (v === undefined && param.def) v = await this.eval(param.def, env, thisVal);
          env.declare(param.name, v);
        }
      }
      env.declare("arguments", args);
      const r = await this.execBlock(fn.body, env, thisVal);
      if (r && r[JS_RETURN]) return r.value;
      return undefined;
    }
    if (typeof fn === "function") {
      // 原生回调里若传了书源函数，包一层同步外壳（纯同步逻辑可用）
      const wrapped = args.map((a) =>
        a && a.__jsFn
          ? (...cbArgs) => {
              const p = this.callValue(a, undefined, cbArgs);
              return p;
            }
          : a
      );
      return fn.apply(thisVal, wrapped);
    }
    throw new Error("尝试调用非函数：" + String(fn));
  }
  async eval(node, env, thisVal) {
    this.tick();
    switch (node.type) {
      case "lit": return node.value;
      case "regex": return new RegExp(node.pattern, node.flags);
      case "this": return thisVal;
      case "ident": return env.get(node.name);
      case "template": {
        let out = "";
        for (const part of node.parts) {
          out += part.text != null ? part.text : String(await this.eval(part.expr, env, thisVal) ?? "");
        }
        return out;
      }
      case "array": {
        const out = [];
        for (const el of node.elems) {
          if (el == null) { out.push(undefined); continue; }
          if (el.spread) out.push(...await this.eval(el.spread, env, thisVal));
          else out.push(await this.eval(el, env, thisVal));
        }
        return out;
      }
      case "object": {
        const out = {};
        for (const prop of node.props) {
          if (prop.spread) {
            Object.assign(out, await this.eval(prop.spread, env, thisVal));
            continue;
          }
          const key = prop.computed ? await this.eval(prop.key, env, thisVal) : prop.key;
          out[key] = await this.eval(prop.value, env, thisVal);
        }
        return out;
      }
      case "func": return this.makeFunction(node, env);
      case "seq":
        await this.eval(node.left, env, thisVal);
        return this.eval(node.right, env, thisVal);
      case "cond":
        return await this.eval(node.test, env, thisVal)
          ? this.eval(node.consequent, env, thisVal)
          : this.eval(node.alternate, env, thisVal);
      case "member": {
        const obj = await this.eval(node.object, env, thisVal);
        if (obj == null) {
          if (node.optional) return undefined;
          throw new Error("读取空值的属性");
        }
        const prop = node.computed ? await this.eval(node.prop, env, thisVal) : node.prop;
        return obj[prop];
      }
      case "call": return this.evalCall(node, env, thisVal);
      case "new": {
        const callee = await this.eval(node.callee, env, thisVal);
        const args = [];
        for (const arg of node.args) {
          if (arg.spread) args.push(...await this.eval(arg.spread, env, thisVal));
          else args.push(await this.eval(arg, env, thisVal));
        }
        if (typeof callee === "function") return new callee(...args);
        if (callee && callee.__jsFn) {
          const obj = {};
          await this.callValue(callee, obj, args);
          return obj;
        }
        throw new Error("new 的目标不是构造函数");
      }
      case "unary": return this.evalUnary(node, env, thisVal);
      case "postfix": {
        const cur = await this.eval(node.arg, env, thisVal);
        await this.assignTo(node.arg, env, thisVal, node.op === "++" ? cur + 1 : cur - 1);
        return cur;
      }
      case "binary": return this.evalBinary(node, env, thisVal);
      case "assign": {
        let value = await this.eval(node.right, env, thisVal);
        if (node.op !== "=") {
          const cur = await this.eval(node.left, env, thisVal);
          value = applyBinary(node.op.slice(0, -1), cur, value);
        }
        await this.assignTo(node.left, env, thisVal, value);
        return value;
      }
      default:
        throw new Error("语法不支持：" + node.type);
    }
  }
  async assignTo(target, env, thisVal, value) {
    if (target.type === "ident") {
      env.set(target.name, value);
      return;
    }
    if (target.type === "member") {
      const obj = await this.eval(target.object, env, thisVal);
      const prop = target.computed ? await this.eval(target.prop, env, thisVal) : target.prop;
      obj[prop] = value;
      return;
    }
    if (target.type === "objPattern" || target.type === "arrPattern") {
      this.bindPattern(target, value, env);
      return;
    }
    throw new Error("赋值目标不支持");
  }
  async evalUnary(node, env, thisVal) {
    if (node.op === "await") return await this.eval(node.arg, env, thisVal);
    if (node.op === "typeof") {
      try {
        const v = await this.eval(node.arg, env, thisVal);
        return v && v.__jsFn ? "function" : typeof v;
      } catch {
        return "undefined";
      }
    }
    if (node.op === "delete") {
      if (node.arg.type === "member") {
        const obj = await this.eval(node.arg.object, env, thisVal);
        const prop = node.arg.computed ? await this.eval(node.arg.prop, env, thisVal) : node.arg.prop;
        return delete obj[prop];
      }
      return true;
    }
    if (node.op === "++" || node.op === "--") {
      const cur = await this.eval(node.arg, env, thisVal);
      const value = node.op === "++" ? cur + 1 : cur - 1;
      await this.assignTo(node.arg, env, thisVal, value);
      return value;
    }
    const v = await this.eval(node.arg, env, thisVal);
    switch (node.op) {
      case "!": return !v;
      case "-": return -v;
      case "+": return +v;
      case "~": return ~v;
      case "void": return undefined;
      default: throw new Error("运算符不支持：" + node.op);
    }
  }
  async evalBinary(node, env, thisVal) {
    if (node.op === "&&") {
      const left = await this.eval(node.left, env, thisVal);
      return left ? this.eval(node.right, env, thisVal) : left;
    }
    if (node.op === "||") {
      const left = await this.eval(node.left, env, thisVal);
      return left ? left : this.eval(node.right, env, thisVal);
    }
    if (node.op === "??") {
      const left = await this.eval(node.left, env, thisVal);
      return left ?? this.eval(node.right, env, thisVal);
    }
    const left = await this.eval(node.left, env, thisVal);
    const right = await this.eval(node.right, env, thisVal);
    return applyBinary(node.op, left, right);
  }
  async evalCall(node, env, thisVal) {
    let fn;
    let callThis = undefined;
    let methodName = null;
    if (node.callee.type === "member") {
      callThis = await this.eval(node.callee.object, env, thisVal);
      if (callThis == null) {
        if (node.optional || node.callee.optional) return undefined;
        throw new Error("读取空值的方法");
      }
      methodName = node.callee.computed
        ? await this.eval(node.callee.prop, env, thisVal)
        : node.callee.prop;
      fn = callThis[methodName];
    } else {
      fn = await this.eval(node.callee, env, thisVal);
    }
    const args = [];
    for (const arg of node.args) {
      if (arg.spread) args.push(...await this.eval(arg.spread, env, thisVal));
      else args.push(await this.eval(arg, env, thisVal));
    }
    // 带书源回调的数组/字符串方法：逐个 await 回调
    if (methodName && args[0] && args[0].__jsFn) {
      const cb = args[0];
      if (Array.isArray(callThis)) {
        if (methodName === "map") {
          const out = [];
          for (let i = 0; i < callThis.length; i++) out.push(await this.callValue(cb, undefined, [callThis[i], i, callThis]));
          return out;
        }
        if (methodName === "filter") {
          const out = [];
          for (let i = 0; i < callThis.length; i++) {
            if (await this.callValue(cb, undefined, [callThis[i], i, callThis])) out.push(callThis[i]);
          }
          return out;
        }
        if (methodName === "forEach") {
          for (let i = 0; i < callThis.length; i++) await this.callValue(cb, undefined, [callThis[i], i, callThis]);
          return undefined;
        }
        if (methodName === "find" || methodName === "findIndex") {
          for (let i = 0; i < callThis.length; i++) {
            if (await this.callValue(cb, undefined, [callThis[i], i, callThis])) {
              return methodName === "find" ? callThis[i] : i;
            }
          }
          return methodName === "find" ? undefined : -1;
        }
        if (methodName === "some" || methodName === "every") {
          for (let i = 0; i < callThis.length; i++) {
            const r = await this.callValue(cb, undefined, [callThis[i], i, callThis]);
            if (methodName === "some" && r) return true;
            if (methodName === "every" && !r) return false;
          }
          return methodName === "every";
        }
        if (methodName === "reduce") {
          let acc = args.length > 1 ? args[1] : callThis[0];
          for (let i = args.length > 1 ? 0 : 1; i < callThis.length; i++) {
            acc = await this.callValue(cb, undefined, [acc, callThis[i], i, callThis]);
          }
          return acc;
        }
        if (methodName === "sort") {
          const arr = [...callThis];
          for (let i = 1; i < arr.length; i++) {
            let j = i;
            while (j > 0 && await this.callValue(cb, undefined, [arr[j - 1], arr[j]]) > 0) {
              [arr[j - 1], arr[j]] = [arr[j], arr[j - 1]];
              j--;
            }
          }
          callThis.length = 0;
          callThis.push(...arr);
          return callThis;
        }
      }
      if (typeof callThis === "string" && methodName === "replace") {
        const pattern = args[0];
        const matches = [];
        if (pattern instanceof RegExp) {
          const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g");
          let m;
          while ((m = re.exec(callThis)) !== null) {
            matches.push(m);
            if (!pattern.flags.includes("g")) break;
            if (m[0] === "") re.lastIndex++;
          }
        } else {
          const idx = callThis.indexOf(String(pattern));
          if (idx >= 0) {
            const m = [String(pattern)];
            m.index = idx;
            matches.push(m);
          }
        }
        let out = "";
        let last = 0;
        for (const m of matches) {
          out += callThis.slice(last, m.index);
          out += String(await this.callValue(cb, undefined, [...m, m.index, callThis]) ?? "");
          last = m.index + m[0].length;
        }
        return out + callThis.slice(last);
      }
    }
    if (methodName === "then" && callThis && typeof callThis.then === "function") {
      const resolved = await callThis;
      if (args[0] && args[0].__jsFn) return this.callValue(args[0], undefined, [resolved]);
      return resolved;
    }
    return this.callValue(fn, callThis, args);
  }
}

function applyBinary(op, left, right) {
  switch (op) {
    case "+": return left + right;
    case "-": return left - right;
    case "*": return left * right;
    case "/": return left / right;
    case "%": return left % right;
    case "**": return left ** right;
    case "==": return left == right;
    case "!=": return left != right;
    case "===": return left === right;
    case "!==": return left !== right;
    case "<": return left < right;
    case ">": return left > right;
    case "<=": return left <= right;
    case ">=": return left >= right;
    case "<<": return left << right;
    case ">>": return left >> right;
    case ">>>": return left >>> right;
    case "&": return left & right;
    case "|": return left | right;
    case "^": return left ^ right;
    case "in": return left in right;
    case "instanceof": return left instanceof right;
    default: throw new Error("运算符不支持：" + op);
  }
}

async function runSourceJs(ctx, code, vars) {
  const java = makeJavaBridge(ctx, vars);
  const source = {
    bookSourceName: ctx.source.bookSourceName,
    bookSourceUrl: ctx.source.bookSourceUrl,
    getKey: () => ctx.source.bookSourceUrl,
    getVariable: () => ctx.vars.get("sourceVariable") || "",
    setVariable: (v) => ctx.vars.set("sourceVariable", String(v)),
    get: (k) => ctx.vars.get(k) || "",
    put: (k, v) => { ctx.vars.set(k, String(v)); return String(v); },
  };
  const cache = {
    get: (k) => ctx.cache.get(k) ?? null,
    put: (k, v) => { ctx.cache.set(k, v); return v; },
    delete: (k) => ctx.cache.delete(k),
  };
  const cookie = {
    getCookie: () => ctx.cookies,
    setCookie: (url, c) => { ctx.cookies = String(c); },
    removeCookie: () => { ctx.cookies = ""; },
  };
  const globals = {
    java, source, cache, cookie,
    result: vars.result ?? "",
    baseUrl: vars.baseUrl || ctx.source.bookSourceUrl || "",
    key: vars.key || "",
    page: vars.page || 1,
    book: vars.book || {},
    chapter: vars.chapter || {},
    Packages: makePackages(),
    JSON, Math, Date, RegExp, String, Number, Boolean, Array, Object,
    Map, Set, Promise, Error,
    parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent, encodeURI, decodeURI,
    undefined, NaN, Infinity,
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  const jsLib = ctx.source.jsLib || "";
  try {
    const interp = new JsInterpreter(globals);
    return await interp.run(jsLib + "\n" + code);
  } catch (err) {
    throw new Error("这个书源的 JS 规则在 Worker 里跑不了（" +
      String(err && err.message ? err.message : err) + "），换一个标「可用」的书源试试");
  }
}

function makeJavaBridge(ctx, vars) {
  return {
    ajax: async (rawUrl) => {
      const { text } = await fetchSourcePage(ctx, String(rawUrl), { baseUrl: vars.baseUrl });
      return text;
    },
    ajaxAll: async (urls) => {
      const out = [];
      for (const u of urls || []) {
        try {
          const { text } = await fetchSourcePage(ctx, String(u), { baseUrl: vars.baseUrl });
          out.push({ body: () => text, url: () => String(u) });
        } catch {
          out.push({ body: () => "", url: () => String(u) });
        }
      }
      return out;
    },
    get: (k) => ctx.vars.get(k) || "",
    put: (k, v) => { ctx.vars.set(k, String(v)); return String(v); },
    md5Encode: (s) => md5Hex(String(s)),
    base64Encode: (s) => btoa(unescape(encodeURIComponent(String(s)))),
    base64Decode: (s) => decodeURIComponent(escape(atob(String(s)))),
    hexEncodeToString: (s) =>
      [...new TextEncoder().encode(String(s))].map((b) => b.toString(16).padStart(2, "0")).join(""),
    hexDecodeToString: (s) => {
      const bytes = String(s).match(/.{1,2}/g) || [];
      return new TextDecoder().decode(new Uint8Array(bytes.map((h) => parseInt(h, 16))));
    },
    timeFormat: (ts) => new Date(Number(ts)).toISOString().slice(0, 19).replace("T", " "),
    log: () => {},
    toast: () => {},
    longToast: () => {},
    getWebViewUA: () => UA,
    startBrowser: () => { throw new Error("这个书源需要网页登录，Worker 里不支持"); },
    startBrowserAwait: () => { throw new Error("这个书源需要网页登录，Worker 里不支持"); },
    openUrl: () => {},
    getString: () => "",
    setContent: () => {},
  };
}

// Packages 子集：Base64 / MD5，其余 Java 类不支持（会抛错并提示）
function makePackages() {
  const b64decode = (s) => Uint8Array.from(atob(String(s)), (c) => c.charCodeAt(0));
  const b64encode = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
  return {
    java: {
      util: {
        Base64: {
          getDecoder: () => ({ decode: b64decode }),
          getEncoder: () => ({ encodeToString: b64encode }),
        },
        Arrays: {
          copyOfRange: (arr, a, b) => new Uint8Array(arr).slice(a, b),
          copyOf: (arr, len) => {
            const out = new Uint8Array(len);
            out.set(new Uint8Array(arr).slice(0, len));
            return out;
          },
        },
      },
      lang: {
        String: function (bytes, a, b, charset) {
          if (typeof bytes === "string") return bytes;
          const arr = new Uint8Array(bytes);
          const slice = typeof a === "number" ? arr.slice(a, a + b) : arr;
          return new TextDecoder("utf-8").decode(slice);
        },
      },
      security: {
        MessageDigest: {
          getInstance: () => ({
            digest: (bytes) => {
              const hex = md5Hex(new TextDecoder().decode(new Uint8Array(bytes)));
              return Uint8Array.from(hex.match(/.{2}/g), (h) => parseInt(h, 16));
            },
          }),
        },
      },
    },
    android: {
      util: { Base64: { decode: b64decode, encodeToString: b64encode } },
    },
  };
}

// MD5（书源签名常用，WebCrypto 不提供）
function md5Hex(input) {
  const bytes = new TextEncoder().encode(String(input));
  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = [];
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296);
  const msg = [...bytes, 0x80];
  while (msg.length % 64 !== 56) msg.push(0);
  const bitLen = bytes.length * 8;
  for (let i = 0; i < 8; i++) msg.push(Math.floor(bitLen / 2 ** (8 * i)) & 0xff);
  let [a0, b0, c0, d0] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  const rotl = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0;
  for (let off = 0; off < msg.length; off += 64) {
    const M = [];
    for (let i = 0; i < 16; i++) {
      M[i] = (msg[off + i * 4] | (msg[off + i * 4 + 1] << 8) |
        (msg[off + i * 4 + 2] << 16) | (msg[off + i * 4 + 3] << 24)) >>> 0;
    }
    let [A, B, C, D] = [a0, b0, c0, d0];
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D; D = C; C = B;
      B = (B + rotl(F, S[i])) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  return [a0, b0, c0, d0]
    .map((n) => [0, 8, 16, 24].map((s) => ((n >>> s) & 0xff).toString(16).padStart(2, "0")).join(""))
    .join("");
}

// ---------- 页面渲染 ----------

function readerLink(target, token) {
  let u = "/?url=" + encodeURIComponent(target);
  if (token) u += "&token=" + encodeURIComponent(token);
  return u;
}

// 粘贴地址表单：首页和阅读页共用。支持粘贴一整段分享文字，自动从里面提取网址。
function pasteForm(token, compact, authed) {
  return `
    <form class="paste-form" method="get" action="/">
      <input class="url-input" name="url" type="text" required autocomplete="off"
             placeholder="把章节 / 目录 / 文章地址粘贴到这里">
      ${token && !authed ? '<input name="token" type="password" placeholder="口令" autocomplete="off">' : ""}
      <div class="row">
        <button type="button" class="ghost paste-btn">从剪贴板粘贴</button>
        <button type="submit" class="primary">${compact ? "转码阅读" : "开始阅读"}</button>
      </div>
    </form>`;
}

const PASTE_SCRIPT = `
  document.querySelectorAll('.paste-form').forEach(function(form){
    var input=form.querySelector('.url-input');
    form.addEventListener('submit',function(){
      var v=input.value.trim();
      var m=v.match(/https?:\\/\\/[^\\s"'<>]+/);
      if(m) input.value=m[0];
      else if(v && !/^https?:\\/\\//i.test(v)) input.value='https://'+v;
    });
    var btn=form.querySelector('.paste-btn');
    btn.addEventListener('click',async function(){
      try{
        var text=await navigator.clipboard.readText();
        if(text){ input.value=text.trim(); input.focus(); }
      }catch(e){
        input.focus();
        btn.textContent='请长按输入框粘贴';
      }
    });
  });`;

function readerPage(ch, token, prefs, history) {
  history = history || [];
  const chars = ch.paragraphs.join("").length;
  const nav = `
    <nav class="nav">
      ${ch.prevChapter ? `<a href="${readerLink(ch.prevChapter, token)}">上一章</a>` : "<span></span>"}
      ${ch.toc ? `<a href="${readerLink(ch.toc, token)}">目录</a>` : "<span></span>"}
      ${ch.nextChapter ? `<a href="${readerLink(ch.nextChapter, token)}">下一章</a>` : "<span></span>"}
    </nav>`;
  const body = ch.paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("\n");
  return pageShell(
    ch.title,
    `
    <button type="button" id="reader-menu-btn" onclick="toggleReaderMenu()">☰</button>
    <div id="reader-backdrop" onclick="toggleReaderMenu(false)"></div>
    <div id="reader-panel">
      <div class="bar">
        <a class="bar-btn" href="/">首页</a>
        <button onclick="togglePaste()">换一章</button>
        <button id="bm-btn" onclick="addBm()">加入书签</button>
        <button onclick="adj(-1)">A-</button>
        <button onclick="adj(1)">A+</button>
        <button onclick="theme()">夜间</button>
      </div>
      <div id="paste-box" class="card">
        <p class="card-title">粘贴章节地址</p>
        ${pasteForm(token, true, true)}
      </div>
      <div id="reader-bookmarks"></div>
      ${history.length ? `` + history.map((h) =>
        `<a class="hist-item" href="${readerLink(h.u, token)}">${escapeHtml(h.t)}</a>`).join("") : ""}
    </div>
    <h1 style="margin-top:54px">${escapeHtml(ch.title)}</h1>
    <div class="meta">已合并 ${ch.pages} 页 · 约 ${chars} 字 · <a href="${escapeAttr(ch.source)}" target="_blank" rel="noopener">原网页</a></div>
    ${nav}
    <article>${body}</article>
    ${nav}
    <script>
      var root=document.documentElement;
      // 字号/夜间由服务端按 Cookie 渲染好，这里只负责调整时写回 Cookie，
      // 这样点「下一章」新页面直接就是调整后的字号，不用重新调。
      var fs=${prefs.fs};
      var dark=${prefs.dark ? "true" : "false"};
      function savePrefs(){
        document.cookie='fs='+fs+'; Path=/; Max-Age=31536000; SameSite=Lax';
        document.cookie='dark='+(dark?'1':'0')+'; Path=/; Max-Age=31536000; SameSite=Lax';
        try{localStorage.setItem('fs',fs);localStorage.setItem('dark',dark?'1':'0');}catch(e){}
      }
      function apply(){root.style.setProperty('--fs',fs+'px');root.classList.toggle('dark',dark);}
      function adj(d){fs=Math.min(28,Math.max(14,fs+d));apply();savePrefs();}
      function theme(){dark=!dark;apply();savePrefs();}
      function addBm(){
        try{
          var list=JSON.parse(localStorage.getItem('bookmarks')||'[]');
          var item={type:'url',title:${"''"},sub:'粘贴地址',url:SOURCE,ts:Date.now()};
          item.title=document.title;
          list=list.filter(function(x){return !(x.type==='url'&&x.url===SOURCE);});
          list.unshift(item);
          localStorage.setItem('bookmarks',JSON.stringify(list.slice(0,100)));
          document.getElementById('bm-btn').textContent='已加入书签';
        }catch(e){}
      }
      (function(){
        try{
          var list=JSON.parse(localStorage.getItem('bookmarks')||'[]');
          if(!list.length)return;
          var box=document.getElementById('reader-bookmarks');
          var html='<h2 class="hist-title">我的书签</h2>';
          list.forEach(function(b){
            if(b.type==='url')html+='<a class="hist-item" href="/?url='+encodeURIComponent(b.url)+'">'+b.title.replace(/</g,'&lt;')+'</a>';
            else html+='<a class="hist-item" href="/">'+(b.title||b.bookName||'').replace(/</g,'&lt;')+'</a>';
          });
          box.innerHTML=html;
        }catch(e){}
      })();

      // 点击翻页：左上 L 形区域（左侧+顶部）上一页，右下 L 形（右侧+底部）下一页，中间不触发
      document.addEventListener('click',function(e){
        if(!document.querySelector('article'))return;
        if(e.target.closest('a,button,input,select,textarea,details,summary,#drawer,#reader-panel'))return;
        if(window.getSelection&&String(window.getSelection()))return;
        var x=e.clientX/window.innerWidth,y=e.clientY/window.innerHeight;
        var prev=(x<0.25||y<0.18),next=(x>0.75||y>0.82);
        if(prev&&next){prev=x<0.5;next=!prev;}
        if(!prev&&!next)return;
        window.scrollBy({top:(next?1:-1)*window.innerHeight*0.92,behavior:'smooth'});
      });
      function toggleReaderMenu(force){
        var panel=document.getElementById('reader-panel');
        var open=force!=null?force:!panel.classList.contains('open');
        panel.classList.toggle('open',open);
        document.getElementById('reader-backdrop').classList.toggle('open',open);
        document.getElementById('reader-menu-btn').textContent=open?'✕':'☰';
      }
      document.querySelectorAll('.paste-form').forEach(function(form){
        form.addEventListener('submit',function(ev){
          try{
            var saved=JSON.parse(localStorage.getItem('sourceImport')||'null');
            if(!saved||!saved.sources)return;
            var m=(form.querySelector('.url-input').value||'').match(/https?:\\/\\/[^\\s"'<>]+/);
            if(!m)return;
            var host=new URL(m[0]).hostname;
            var hit=saved.sources.some(function(s){
              try{return s.level!=='不支持'&&new URL(s.url).hostname===host;}catch(e){return false;}
            });
            if(hit){ev.preventDefault();location.href='/?match='+encodeURIComponent(m[0]);}
          }catch(e){}
        });
      });
      function togglePaste(){
        var box=document.getElementById('paste-box');
        box.hidden=!box.hidden;
        if(!box.hidden) box.querySelector('.url-input').focus();
      }
      // 阅读进度：把滚动位置（占全文比例）存进历史记录 Cookie，
      // 关掉页面再从首页历史点进来，直接回到上次读到的地方。
      var SOURCE=${JSON.stringify(ch.source)};
      function readHist(){
        try{
          var m=document.cookie.match(/(?:^|; )hist=([^;]*)/);
          return m?JSON.parse(decodeURIComponent(m[1])):[];
        }catch(e){return [];}
      }
      function docMax(){return Math.max(1,document.documentElement.scrollHeight-innerHeight);}
      (function restorePos(){
        var entry=readHist().find(function(h){return h.u===SOURCE;});
        if(entry&&entry.r>0.02&&entry.r<0.98){
          scrollTo(0,entry.r*docMax());
          var tip=document.createElement('div');
          tip.className='resume-tip';
          tip.textContent='已回到上次读到的位置';
          document.body.appendChild(tip);
          setTimeout(function(){tip.remove();},2500);
        }
      })();
      var saveTimer=null;
      function savePos(){
        var hist=readHist();
        var entry=hist.find(function(h){return h.u===SOURCE;});
        if(!entry)return;
        entry.r=Math.round((scrollY/docMax())*1000)/1000;
        document.cookie='hist='+encodeURIComponent(JSON.stringify(hist))+
          '; Path=/; Max-Age=31536000; SameSite=Lax';
      }
      addEventListener('scroll',function(){
        clearTimeout(saveTimer);saveTimer=setTimeout(savePos,400);
      },{passive:true});
      addEventListener('pagehide',savePos);
      ${PASTE_SCRIPT}
    </script>`,
    prefs
  );
}

// 目录页：章节列表，点任意一章走 Worker 转码；顶部可筛选
function tocPage(book, token, prefs) {
  const items = book.chapterLinks
    .slice(0, 1000)
    .map(
      (l) =>
        `<a class="hist-item toc-item" href="${readerLink(l.href, token)}">${escapeHtml(l.text)}</a>`
    )
    .join("");
  return pageShell(
    book.title,
    `
    <div class="bar">
      <a class="bar-btn" href="/">首页</a>
      <button onclick="theme()">夜间</button>
      <button id="toc-reverse" onclick="reverseToc()">倒序</button>
    </div>
    <h1>${escapeHtml(book.title)}</h1>
    <div class="meta">共 ${book.chapterLinks.length} 章 · <a href="${escapeAttr(book.source)}" target="_blank" rel="noopener">原网页</a></div>
    <div class="card">
      <input id="toc-filter" type="text" placeholder="筛选章节，如：第100章" autocomplete="off"
             style="width:100%;box-sizing:border-box;padding:12px 14px;font-size:16px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font-family:inherit">
    </div>
    <div id="toc-list">${items}</div>
    <script>
      var root=document.documentElement;
      var dark=${prefs.dark ? "true" : "false"};
      function theme(){
        dark=!dark;
        root.classList.toggle('dark',dark);
        document.cookie='dark='+(dark?'1':'0')+'; Path=/; Max-Age=31536000; SameSite=Lax';
      }
      var reversed=false;
      function reverseToc(){
        reversed=!reversed;
        var list=document.getElementById('toc-list');
        Array.from(list.children).reverse().forEach(function(el){list.appendChild(el);});
        document.getElementById('toc-reverse').textContent=reversed?'正序':'倒序';
      }
      document.getElementById('toc-filter').addEventListener('input',function(){
        var q=this.value.trim();
        document.querySelectorAll('.toc-item').forEach(function(a){
          a.style.display=(!q||a.textContent.includes(q))?'':'none';
        });
      });
    </script>`,
    prefs
  );
}

// 书源区 UI（首页）：导入合集链接/JSON，选源搜索，目录，正文
const SOURCE_UI = `
    <details class="menu-sec top-section" open>
      <summary>搜索</summary>
      <div class="card" id="source-card">
        <div id="source-search" hidden>
          <select id="source-select"
                  style="width:100%;box-sizing:border-box;padding:12px;font-size:15px;border:1px solid var(--line);border-radius:8px;margin:0 0 10px;background:var(--bg);color:var(--fg);font-family:inherit"></select>
          <div class="paste-form">
            <input id="search-key" type="text" placeholder="输入书名或作者搜索" autocomplete="off">
            <div class="row"><button type="button" class="primary" id="search-btn">搜索</button></div>
          </div>
        </div>
        <p class="meta" id="search-hint" style="text-align:left;margin:0">还没导入书源，先到下面「书源导入」导入合集。</p>
        <div id="source-status" class="meta" style="text-align:left;margin:10px 0 0"></div>
      </div>
    </details>
    <details class="menu-sec top-section">
      <summary>书源导入</summary>
      <div class="card">
        <p class="card-title">导入书源（阅读 Legado 格式）</p>
        <input id="import-url" type="text" placeholder="粘贴书源合集导入链接" autocomplete="off"
               style="width:100%;box-sizing:border-box;padding:12px 14px;font-size:15px;border:1px solid var(--line);border-radius:8px;margin-bottom:10px;background:var(--bg);color:var(--fg);font-family:inherit">
        <div class="paste-form"><div class="row">
          <button type="button" class="ghost" id="import-url-btn">从链接导入</button>
          <button type="button" class="ghost" id="import-file-btn">从文件导入</button>
          <input type="file" id="import-file" accept=".json,.txt" hidden>
        </div></div>
      </div>
    </details>
    </div>
    <button type="button" id="collapse-btn" hidden
      style="position:fixed;top:12px;left:12px;z-index:80;border:1px solid var(--line);background:var(--bg);color:var(--fg);border-radius:8px;padding:5px 10px;cursor:pointer;font-size:16px;line-height:1.2">☰</button>
    <div id="source-view"></div>
    <script>
    (function(){
      var statusEl=document.getElementById('source-status');
      var view=document.getElementById('source-view');
      var select=document.getElementById('source-select');
      var state={collectionId:null,sources:[],importUrl:'',book:null,chapters:[],chapterIndex:-1,sourceIndex:0,searchSeq:0,tocReversed:false};
      function esc(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
      function status(msg){statusEl.textContent=msg||'';}
      function setTopHidden(hidden){
        document.body.classList.toggle('reading',hidden);
        document.body.classList.remove('drawer-open');
        var btn=document.getElementById('collapse-btn');
        btn.hidden=!hidden;
        btn.textContent='☰';
      }
      document.getElementById('collapse-btn').addEventListener('click',function(){
        var open=document.body.classList.toggle('drawer-open');
        this.textContent=open?'✕':'☰';
      });
      document.getElementById('drawer-backdrop').addEventListener('click',function(){
        document.body.classList.remove('drawer-open');
        document.getElementById('collapse-btn').textContent='☰';
      });
      function loadBookmarks(){
        try{return JSON.parse(localStorage.getItem('bookmarks')||'[]');}catch(e){return [];}
      }
      function saveBookmarks(list){
        try{localStorage.setItem('bookmarks',JSON.stringify(list.slice(0,100)));}catch(e){}
        scheduleSyncPush();
      }
      // ---- 账号同步 ----
      var accountUser=null, syncTimer=null;
      function histFromCookie(){
        try{
          var m=document.cookie.match(/(?:^|; )hist=([^;]*)/);
          return m?JSON.parse(decodeURIComponent(m[1])):[];
        }catch(e){return [];}
      }
      function scheduleSyncPush(){
        if(!accountUser)return;
        clearTimeout(syncTimer);
        syncTimer=setTimeout(pushSync,1200);
      }
      async function pushSync(){
        if(!accountUser)return;
        var imp=null;
        try{imp=JSON.parse(localStorage.getItem('sourceImport')||'null');}catch(e){}
        try{
          await fetch('/api/sync',{method:'POST',headers:{'content-type':'application/json'},
            body:JSON.stringify({bookmarks:loadBookmarks(),history:histFromCookie(),sourceImport:imp})});
        }catch(e){}
      }
      async function pullSync(){
        try{
          var res=await fetch('/api/sync');
          var data=await res.json();
          if(!data.data){await pushSync();return;}
          var remote=data.data;
          // 书签合并：同书取更新的
          var merged={};
          (remote.bookmarks||[]).concat(loadBookmarks()).forEach(function(b){
            var k=bookmarkKey(b);
            if(!merged[k]||(b.ts||0)>(merged[k].ts||0))merged[k]=b;
          });
          var list=Object.values(merged).sort(function(a,b){return (b.ts||0)-(a.ts||0);}).slice(0,100);
          try{localStorage.setItem('bookmarks',JSON.stringify(list));}catch(e){}
          renderBookmarks();
          // 历史合并写回 Cookie
          var histMap={};
          (remote.history||[]).concat(histFromCookie()).forEach(function(h){if(h&&h.u&&!histMap[h.u])histMap[h.u]=h;});
          var hist=Object.values(histMap).slice(0,5);
          if(hist.length)document.cookie='hist='+encodeURIComponent(JSON.stringify(hist))+'; Path=/; Max-Age=31536000; SameSite=Lax';
          // 书源导入：本地没有就用账号的
          if(remote.sourceImport&&remote.sourceImport.sources&&remote.sourceImport.sources.length&&!state.sources.length){
            state.collectionId=remote.sourceImport.collectionId;
            state.sources=remote.sourceImport.sources;
            state.importUrl=remote.sourceImport.importUrl||'';
            try{localStorage.setItem('sourceImport',JSON.stringify(remote.sourceImport));}catch(e){}
            renderSources();
          }
          // 合并结果和云端一样就不回推，省一次上传（书源列表不小）
          var sameBookmarks=JSON.stringify(list)===JSON.stringify((remote.bookmarks||[]).slice(0,100));
          var sameHistory=JSON.stringify(hist)===JSON.stringify((remote.history||[]).slice(0,5));
          if(!(sameBookmarks&&sameHistory&&remote.sourceImport))await pushSync();
        }catch(e){}
      }
      function renderAccount(){
        var box=document.getElementById('account-body');
        if(!box)return;
        if(accountUser){
          box.innerHTML='<p style="margin:0 0 10px">已登录：<b>'+esc(accountUser)+'</b>，书签/历史/书源自动同步</p>'
            +'<div class="row" style="display:flex;gap:10px"><button type="button" class="ghost" id="sync-now" style="flex:1;padding:11px;border-radius:8px;cursor:pointer;font-family:inherit">立即同步</button>'
            +'<button type="button" class="ghost" id="logout-btn" style="flex:1;padding:11px;border-radius:8px;cursor:pointer;font-family:inherit">退出登录</button></div>';
          document.getElementById('sync-now').addEventListener('click',async function(){await pullSync();status('已同步');});
          document.getElementById('logout-btn').addEventListener('click',async function(){
            await fetch('/api/auth/logout',{method:'POST'});accountUser=null;renderAccount();
          });
        }else{
          box.innerHTML='<div class="paste-form"><input id="acc-user" type="text" placeholder="用户名" autocomplete="username">'
            +'<input id="acc-pass" type="password" placeholder="密码（至少6位）" autocomplete="current-password">'
            +'<div class="row"><button type="button" class="primary" id="login-btn">登录</button>'
            +'<button type="button" class="ghost" id="register-btn">注册</button></div>'
            +'<p class="meta" style="text-align:left;margin:10px 0 0">登录后书源、书签、历史记录跟着账号走，换设备登录即可。</p></div>';
          var doAuth=async function(path){
            var u=document.getElementById('acc-user').value.trim();
            var p=document.getElementById('acc-pass').value;
            try{
              var res=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:u,password:p})});
              var data=await res.json();
              if(!res.ok)throw new Error(data.error||'失败');
              accountUser=data.username;renderAccount();await pullSync();status('登录成功，已同步');
            }catch(e){status(e.message);}
          };
          document.getElementById('login-btn').addEventListener('click',function(){doAuth('/api/auth/login');});
          document.getElementById('register-btn').addEventListener('click',function(){doAuth('/api/auth/register');});
        }
      }
      (async function(){
        try{
          var res=await fetch('/api/auth/me');
          var data=await res.json();
          accountUser=data.username||null;
        }catch(e){}
        renderAccount();
        // 同步拉取延后到空闲时，不挡首屏
        if(accountUser)setTimeout(pullSync,600);
      })();

      // 点击翻页：左上 L 形区域（左侧+顶部）上一页，右下 L 形（右侧+底部）下一页，中间不触发
      document.addEventListener('click',function(e){
        if(!document.querySelector('article'))return;
        if(e.target.closest('a,button,input,select,textarea,details,summary,#drawer,#reader-panel'))return;
        if(window.getSelection&&String(window.getSelection()))return;
        var x=e.clientX/window.innerWidth,y=e.clientY/window.innerHeight;
        var prev=(x<0.25||y<0.18),next=(x>0.75||y>0.82);
        if(prev&&next){prev=x<0.5;next=!prev;}
        if(!prev&&!next)return;
        window.scrollBy({top:(next?1:-1)*window.innerHeight*0.92,behavior:'smooth'});
      });

      function bookmarkKey(b){
        // 书源收藏一本书只留一条，进度随阅读自动更新
        if(b.type==='source')return 'source|'+b.sourceIndex+'|'+(b.bookUrl||'');
        return b.type+'|'+(b.url||'');
      }
      function updateBookmarkProgress(chapterIndex,chapter){
        var list=loadBookmarks();
        var hit=list.find(function(b){
          return b.type==='source'&&b.sourceIndex===state.sourceIndex&&
            state.book&&b.bookUrl===state.book.bookUrl;
        });
        if(!hit)return;
        hit.chapterIndex=chapterIndex;
        hit.chapterTitle=chapter.name;
        hit.chapterUrl=chapter.url;
        hit.title=(state.book.name||hit.bookName||'')+' · 读到 '+chapter.name;
        hit.ts=Date.now();
        // 最近读的排前面
        list=[hit].concat(list.filter(function(b){return b!==hit;}));
        saveBookmarks(list);
        renderBookmarks();
      }
      function addBookmark(b){
        var list=loadBookmarks().filter(function(x){return bookmarkKey(x)!==bookmarkKey(b);});
        b.ts=Date.now();
        list.unshift(b);
        saveBookmarks(list);
        renderBookmarks();
      }
      function renderBookmarks(){
        var box=document.getElementById('bookmarks');
        var list=loadBookmarks();
        if(!list.length){box.innerHTML='';return;}
        box.innerHTML='<h2 class="hist-title">我的书签</h2>'+list.map(function(b,i){
          return '<div class="hist-item" style="display:flex;justify-content:space-between;align-items:center;gap:10px">'+
            '<a href="#" data-bm="'+i+'" style="flex:1;color:inherit;text-decoration:none"><b>'+esc(b.title)+'</b>'+
            (b.sub?'<br><span style="color:var(--muted);font-size:14px">'+esc(b.sub)+'</span>':'')+'</a>'+
            '<button type="button" data-bm-del="'+i+'" title="删除书签" style="border:1px solid var(--line);background:var(--bg);color:var(--muted);border-radius:6px;padding:4px 10px;cursor:pointer">删</button></div>';
        }).join('');
        box.querySelectorAll('[data-bm]').forEach(function(a){
          a.addEventListener('click',function(e){
            e.preventDefault();
            var b=loadBookmarks()[Number(a.getAttribute('data-bm'))];
            if(!b)return;
            if(b.type==='url'){location.href='/?url='+encodeURIComponent(b.url);return;}
            if(!state.collectionId){status('书源还没导入，先导入书源合集再打开这个书签');return;}
            openBook({name:b.bookName,author:b.author,bookUrl:b.bookUrl,sourceIndex:b.sourceIndex},b.chapterIndex);
          });
        });
        box.querySelectorAll('[data-bm-del]').forEach(function(btn){
          btn.addEventListener('click',function(){
            var list=loadBookmarks();
            list.splice(Number(btn.getAttribute('data-bm-del')),1);
            saveBookmarks(list);
            renderBookmarks();
          });
        });
      }
      function cookiesFor(idx){
        try{return (JSON.parse(localStorage.getItem('sourceCookies')||'{}'))[idx]||'';}catch(e){return '';}
      }
      function saveCookies(idx,c){
        if(!c)return;
        try{
          var all=JSON.parse(localStorage.getItem('sourceCookies')||'{}');
          all[idx]=c;localStorage.setItem('sourceCookies',JSON.stringify(all));
        }catch(e){}
      }
      async function api(path,body){
        // 25 秒超时 + 自动重试一次：页面闲置久了连接会被浏览器回收，
        // 不设超时会一直卡在「加载中」
        for(var attempt=0;attempt<2;attempt++){
          try{
            var ctrl=typeof AbortController!=='undefined'?new AbortController():null;
            var timer=ctrl?setTimeout(function(){ctrl.abort();},25000):null;
            var res=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal:ctrl?ctrl.signal:undefined});
            if(timer)clearTimeout(timer);
            var data=await res.json();
            if(!res.ok)throw new Error(data.error||('HTTP '+res.status));
            return data;
          }catch(e){
            if(attempt===1)throw (e&&e.name==='AbortError')?new Error('加载超时，网络或原站太慢，再点一次试试'):e;
          }
        }
      }
      function renderSources(){
        var ok=state.sources.filter(function(s){return s.level==='可用';}).length;
        var part=state.sources.filter(function(s){return s.level==='部分';}).length;
        select.innerHTML=
          (ok>1?'<option value="all">全部可用源合并搜索（'+ok+' 个）</option>':'')+
          state.sources.map(function(s){
            var dis=s.level==='不支持'?' disabled':'';
            return '<option value="'+s.index+'"'+dis+'>'+esc(s.name)+'（'+esc(s.level)+'）</option>';
          }).join('');
        // 默认合并搜索；只有一个可用源时选它；都没有选第一个「部分」源，
        // 避免一上来选到合集开头的信息类源搜出奇怪的网址
        if(ok>1)select.value='all';
        else{
          var first=state.sources.find(function(s){return s.level==='可用';})||
            state.sources.find(function(s){return s.level==='部分';});
          if(first)select.value=String(first.index);
        }
        document.getElementById('source-search').hidden=!state.sources.length;var hint=document.getElementById('search-hint');if(hint)hint.hidden=!!state.sources.length;
        status('已导入 '+state.sources.length+' 个书源：可用 '+ok+'，部分兼容 '+part+'，其余不支持（已禁用）。默认合并搜索全部可用源，也可以下拉选单个源。');
      }
      async function doImport(body,importUrl){
        status('正在导入…');
        var data=await api('/api/sources/import',body);
        state.collectionId=data.collectionId;
        state.sources=data.sources;
        state.importUrl=importUrl||'';
        try{localStorage.setItem('sourceImport',JSON.stringify({collectionId:state.collectionId,sources:state.sources,importUrl:state.importUrl}));}catch(e){}
        renderSources();
        scheduleSyncPush();
      }
      document.getElementById('import-url-btn').addEventListener('click',async function(){
        var u=document.getElementById('import-url').value.trim();
        if(!u){status('先粘贴导入链接');return;}
        try{await doImport({url:u},u);}catch(e){status('导入失败：'+e.message);}
      });
      var fileInput=document.getElementById('import-file');
      document.getElementById('import-file-btn').addEventListener('click',function(){fileInput.click();});
      fileInput.addEventListener('change',async function(){
        var f=fileInput.files[0];if(!f)return;
        try{await doImport({json:await f.text()},'');}catch(e){status('导入失败：'+e.message);}
      });
      // 恢复上次导入
      try{
        var saved=JSON.parse(localStorage.getItem('sourceImport')||'null');
        if(saved&&saved.sources&&saved.sources.length){
          state.collectionId=saved.collectionId;state.sources=saved.sources;state.importUrl=saved.importUrl||'';
          if(state.importUrl)document.getElementById('import-url').value=state.importUrl;
          renderSources();
        }
      }catch(e){}
      renderBookmarks();
      function matchSourceForUrl(u){
        try{
          var host=new URL(u).hostname;
          var cands=state.sources.filter(function(s){
            if(s.level==='不支持')return false;
            try{return new URL(s.url).hostname===host;}catch(e){return false;}
          });
          cands.sort(function(a,b){return (a.level==='可用'?0:1)-(b.level==='可用'?0:1);});
          return cands[0]||null;
        }catch(e){return null;}
      }
      async function openMatchedChapter(u,idx){
        state.searchSeq++;
        setTopHidden(true);
        view.innerHTML='<p class="meta">正在按书源规则加载…</p>';
        window.scrollTo(0,0);
        try{
          var data=await sourceApi('/api/sources/content',{chapterUrl:u},idx);
          var c=data.content;
          var srcName=(state.sources[idx]||{}).name||'';
          var navHtml='<nav class="nav">'
            +(c.nav&&c.nav.prev?'<a href="#" data-mnav="'+esc(c.nav.prev)+'">上一章</a>':'<span></span>')
            +(c.nav&&c.nav.toc?'<a href="/?url='+encodeURIComponent(c.nav.toc)+'">目录</a>':'<span></span>')
            +(c.nav&&c.nav.next?'<a href="#" data-mnav="'+esc(c.nav.next)+'">下一章</a>':'<span></span>')
            +'</nav>';
          view.innerHTML='<h1>'+esc(c.title||'章节')+'</h1>'
            +'<div class="meta">书源「'+esc(srcName)+'」规则 · 已合并 '+c.pages+' 页 · 约 '
            +c.paragraphs.join('').length+' 字 · <a href="'+esc(u)+'" target="_blank" rel="noopener">原网页</a></div>'
            +navHtml+'<article>'+c.paragraphs.map(function(p){return '<p>'+esc(p)+'</p>';}).join('')+'</article>'+navHtml;
          if(c.nav&&c.nav.next)setTimeout(function(){
            sourceApi('/api/sources/content',{chapterUrl:c.nav.next},idx).catch(function(){});
          },800);
          view.querySelectorAll('[data-mnav]').forEach(function(a){
            a.addEventListener('click',function(ev){ev.preventDefault();openMatchedChapter(a.getAttribute('data-mnav'),idx);});
          });
        }catch(e){
          view.innerHTML='<p class="meta">书源规则加载失败：'+esc(e.message)
            +'，<a href="/?url='+encodeURIComponent(u)+'">改用通用提取</a></p>';
          setTopHidden(false);
        }
      }
      document.querySelectorAll('.paste-form').forEach(function(form){
        form.addEventListener('submit',function(ev){
          var input=form.querySelector('.url-input');
          var m=(input.value||'').match(/https?:\\/\\/[^\\s"'<>]+/);
          if(!m||!state.sources.length)return;
          var hit=matchSourceForUrl(m[0]);
          if(!hit)return;
          ev.preventDefault();
          openMatchedChapter(m[0],hit.index);
        });
      });
      (function(){
        var mu=new URLSearchParams(location.search).get('match');
        if(mu&&state.sources.length){
          var hit=matchSourceForUrl(mu);
          if(hit)openMatchedChapter(mu,hit.index);
        }
      })();
      async function sourceApi(path,extra,idxOverride){
        var idx=idxOverride!=null?idxOverride:Number(select.value||0);
        state.sourceIndex=idx;
        var body=Object.assign({collectionId:state.collectionId,sourceIndex:idx,cookies:cookiesFor(idx)},extra);
        try{
          var data=await api(path,body);
          saveCookies(idx,data.cookies);
          return data;
        }catch(e){
          if(/过期/.test(e.message)&&state.importUrl){
            await doImport({url:state.importUrl},state.importUrl);
            return sourceApi(path,extra,idx);
          }
          throw e;
        }
      }
      function renderResults(books,key,note){
        var sorted=books.slice().sort(function(a,b){
          function score(x){
            if(x.name===key)return 0;
            if(x.name&&x.name.indexOf(key)===0)return 1;
            if(x.name&&x.name.indexOf(key)>=0)return 2;
            return 3;
          }
          return score(a)-score(b);
        });
        view.innerHTML='<h2 class="hist-title">搜索结果（'+sorted.length+'）</h2>'+
          (note?'<p class="meta" style="text-align:left">'+esc(note)+'</p>':'')+
          sorted.map(function(b,i){
            return '<a class="hist-item" href="#" data-book="'+i+'"><b>'+esc(b.name)+'</b>'+
              (b.author?' · '+esc(b.author):'')+
              (b.sourceName?' <span style="color:var(--muted);font-size:13px">['+esc(b.sourceName)+']</span>':'')+
              (b.lastChapter?'<br><span style="color:var(--muted);font-size:14px">'+esc(b.lastChapter)+'</span>':'')+'</a>';
          }).join('');
        view.querySelectorAll('[data-book]').forEach(function(a){
          a.addEventListener('click',function(e){
            e.preventDefault();
            openBook(sorted[Number(a.getAttribute('data-book'))]);
          });
        });
      }
      async function mergedSearch(key,seq){
        // 只搜「可用」源，同名同址的重复源只搜一次
        var seen={},targets=[];
        state.sources.forEach(function(s){
          if(s.level!=='可用')return;
          var k=s.name+'|'+s.url;
          if(seen[k])return;
          seen[k]=1;targets.push(s);
        });
        var books=[],seenBook={},done=0,failed=0,cursor=0;
        view.innerHTML='<p class="meta">正在合并搜索 '+targets.length+' 个可用源…</p>';
        async function worker(){
          while(cursor<targets.length&&seq===state.searchSeq){
            var s=targets[cursor++];
            try{
              var data=await sourceApi('/api/sources/search',{key:key,page:1},s.index);
              (data.books||[]).forEach(function(b){
                var bk=(b.name||'')+'|'+(b.author||'');
                if(seenBook[bk])return;
                seenBook[bk]=1;
                b.sourceIndex=s.index;b.sourceName=s.name;
                books.push(b);
              });
            }catch(e){failed++;}
            if(seq!==state.searchSeq)return;
            done++;
            renderResults(books,key,'已搜 '+done+'/'+targets.length+' 个源'+
              (failed?'，'+failed+' 个失败':'')+(done<targets.length?'，继续搜索中…':''));
          }
        }
        var workers=[];
        for(var i=0;i<Math.min(8,targets.length);i++)workers.push(worker());
        await Promise.all(workers);
        if(seq!==state.searchSeq)return;
        if(!books.length){
          view.innerHTML='<p class="meta">合并搜索了 '+targets.length+' 个可用源，没搜到（'+failed+' 个源请求失败）。换个关键词，或下拉选「部分」源单独搜试试。</p>';
        }
      }
      document.getElementById('search-btn').addEventListener('click',async function(){
        var key=document.getElementById('search-key').value.trim();
        if(!key)return;
        var seq=++state.searchSeq;
        if(select.value==='all'){
          try{await mergedSearch(key,seq);}
          catch(e){if(seq===state.searchSeq)view.innerHTML='<p class="meta">搜索失败：'+esc(e.message)+'</p>';}
          return;
        }
        view.innerHTML='<p class="meta">正在搜索…</p>';
        try{
          var data=await sourceApi('/api/sources/search',{key:key,page:1});
          if(seq!==state.searchSeq)return;
          if(!data.books.length){view.innerHTML='<p class="meta">没搜到，换个书源试试。</p>';return;}
          data.books.forEach(function(b){b.sourceIndex=state.sourceIndex;});
          renderResults(data.books,key,'');
        }catch(e){if(seq===state.searchSeq)view.innerHTML='<p class="meta">搜索失败：'+esc(e.message)+'</p>';}
      });
      async function openBook(book,resumeIndex){
        state.searchSeq++;
        view.innerHTML='<p class="meta">正在加载目录…</p>';
        try{
          var data=await sourceApi('/api/sources/book',{bookUrl:book.bookUrl},book.sourceIndex);
          state.book=Object.assign({},book,data.book);
          state.chapters=data.book.chapters;
          if(resumeIndex!=null&&resumeIndex>=0&&resumeIndex<state.chapters.length){
            openChapter(resumeIndex);
          }else{
            renderToc();
          }
        }catch(e){view.innerHTML='<p class="meta">加载目录失败：'+esc(e.message)+'</p>';}
      }
      function renderToc(){
        setTopHidden(false);
        var b=state.book;
        view.innerHTML='<h2 class="hist-title">'+esc(b.name||'目录')+'</h2>'+
          (b.author?'<p class="meta" style="text-align:left">'+esc(b.author)+(b.kind?' · '+esc(b.kind):'')+'</p>':'')+
          (b.intro?'<p style="line-height:1.8">'+esc(b.intro)+'</p>':'')+
          '<p class="meta" style="text-align:left">共 '+state.chapters.length+' 章 '+
          '<button type="button" id="fav-book" style="border:1px solid var(--line);background:var(--bg);color:var(--fg);border-radius:6px;padding:4px 12px;cursor:pointer">收藏本书</button> '+
          '<button type="button" id="toc-reverse" style="border:1px solid var(--line);background:var(--bg);color:var(--fg);border-radius:6px;padding:4px 12px;cursor:pointer">'+(state.tocReversed?'正序':'倒序')+'</button></p>'+
          state.chapters.map(function(c,i){return {c:c,i:i};})
            .sort(function(a,b){return state.tocReversed?b.i-a.i:a.i-b.i;})
            .map(function(x){
              return '<a class="hist-item" href="#" data-ch="'+x.i+'">'+esc(x.c.name)+'</a>';
            }).join('');
        document.getElementById('toc-reverse').addEventListener('click',function(){
          state.tocReversed=!state.tocReversed;
          renderToc();
        });
        var fav=document.getElementById('fav-book');
        if(fav)fav.addEventListener('click',function(){
          var src=state.sources.find(function(s){return s.index===state.sourceIndex;});
          addBookmark({type:'source',title:b.name||'未命名',sub:(b.author?b.author+' · ':'')+(src?src.name:''),
            sourceIndex:state.sourceIndex,sourceName:src?src.name:'',bookName:b.name,author:b.author,
            bookUrl:b.bookUrl,chapterIndex:-1});
          fav.textContent='已收藏';
        });
        view.querySelectorAll('[data-ch]').forEach(function(a){
          a.addEventListener('click',function(e){
            e.preventDefault();
            openChapter(Number(a.getAttribute('data-ch')));
          });
        });
        view.scrollIntoView();
      }
      async function openChapter(i){
        if(i<0||i>=state.chapters.length)return;
        state.chapterIndex=i;
        setTopHidden(true);
        window.scrollTo(0,0);
        var ch=state.chapters[i];
        view.innerHTML='<p class="meta">正在加载正文…</p>';
        try{
          var nextCh=state.chapters[i+1];
          var data=await sourceApi('/api/sources/content',{chapterUrl:ch.url,chapterTitle:ch.name,nextChapterUrl:nextCh?nextCh.url:''},state.sourceIndex);
          updateBookmarkProgress(i,ch);
          var nav='<nav class="nav">'+
            (i>0?'<a href="#" class="prev-ch">上一章</a>':'<span></span>')+
            '<a href="#" class="back-toc">目录</a>'+
            (i<state.chapters.length-1?'<a href="#" class="next-ch">下一章</a>':'<span></span>')+'</nav>';
          view.innerHTML='<div class="bar"><button id="font-minus">A-</button><button id="font-plus">A+</button><button id="theme-btn">夜间</button><button id="bookmark-btn">加入书签</button></div>'+
            '<h1>'+esc(ch.name)+'</h1><div class="meta">已合并 '+data.content.pages+' 页 · 共 '+data.content.paragraphs.join('').length+' 字</div>'+nav+
            '<article>'+data.content.paragraphs.map(function(p){return '<p>'+esc(p)+'</p>';}).join('')+'</article>'+nav;
          var root=document.documentElement;
          function curFs(){return parseInt(getComputedStyle(root).getPropertyValue('--fs'))||19;}
          function setFs(v){
            v=Math.min(28,Math.max(14,v));
            root.style.setProperty('--fs',v+'px');
            document.cookie='fs='+v+'; Path=/; Max-Age=31536000; SameSite=Lax';
          }
          document.getElementById('font-minus').addEventListener('click',function(){setFs(curFs()-1);});
          document.getElementById('font-plus').addEventListener('click',function(){setFs(curFs()+1);});
          document.getElementById('theme-btn').addEventListener('click',function(){
            var dark=!root.classList.contains('dark');
            root.classList.toggle('dark',dark);
            document.cookie='dark='+(dark?'1':'0')+'; Path=/; Max-Age=31536000; SameSite=Lax';
          });
          document.getElementById('bookmark-btn').addEventListener('click',function(){
            var src=state.sources.find(function(s){return s.index===state.sourceIndex;});
            addBookmark({type:'source',title:(state.book.name||'')+' '+ch.name,
              sub:src?src.name:'',sourceIndex:state.sourceIndex,sourceName:src?src.name:'',
              bookName:state.book.name,author:state.book.author,bookUrl:state.book.bookUrl,
              chapterIndex:i,chapterTitle:ch.name,chapterUrl:ch.url});
            this.textContent='已加入书签';
          });
          view.querySelectorAll('.prev-ch').forEach(function(a){a.addEventListener('click',function(e){e.preventDefault();openChapter(i-1);});});
          view.querySelectorAll('.next-ch').forEach(function(a){a.addEventListener('click',function(e){e.preventDefault();openChapter(i+1);});});
          view.querySelectorAll('.back-toc').forEach(function(a){a.addEventListener('click',function(e){e.preventDefault();renderToc();});});
          view.scrollIntoView();
          // 空闲时预取下一章进服务端缓存，点下一章直接出
          if(nextCh)setTimeout(function(){
            sourceApi('/api/sources/content',{chapterUrl:nextCh.url,chapterTitle:nextCh.name},state.sourceIndex).catch(function(){});
          },800);
        }catch(e){view.innerHTML='<p class="meta">加载正文失败：'+esc(e.message)+'</p>';}
      }
    })();
    </script>`;


function homePage(token, prefs, history, authed) {
  // 历史记录服务端渲染（Cookie 里最近 5 条），打开首页直接能点
  const histHtml = history.length
    ? `` +
      history
        .slice(0, 5)
        .map(
          (h) =>
            `<a class="hist-item" href="/?url=${encodeURIComponent(h.u)}">${escapeHtml(h.t)}</a>`
        )
        .join("") +
      `<p><a class="ghost clear-link" href="/?clear=1">清空记录</a></p>`
    : "";
  return pageShell(
    "通用转码阅读",
    `
    <div id="drawer-backdrop"></div>
    <div id="drawer">
    <h1 class="top-section">通用转码阅读</h1>
    <details class="menu-sec top-section" open>
      <summary>我的书签</summary>
      <div id="bookmarks"></div>
    </details>
    ${SOURCE_UI}
    <details class="menu-sec top-section">
      <summary>最近阅读</summary>
      <div>${histHtml || '<p class="meta" style="text-align:left">还没有记录</p>'}</div>
    </details>
    <details class="menu-sec top-section">
      <summary>粘贴地址阅读</summary>
      <div class="card">${pasteForm(token, false, authed)}</div>
    </details>
    <details class="menu-sec top-section">
      <summary>账号同步</summary>
      <div class="card" id="account-card">
        <div id="account-body"><p class="meta" style="text-align:left">正在检查登录状态…</p></div>
      </div>
    </details>
    <script>
      ${PASTE_SCRIPT}
      // 设了口令时，点历史记录前把输入框里的口令带上
      var tokenInput=document.querySelector('input[name="token"]');
      if(tokenInput){
        document.querySelectorAll('.hist-item').forEach(function(a){
          a.addEventListener('click',function(e){
            if(tokenInput.value){
              e.preventDefault();
              location.href=a.getAttribute('href')+'&token='+encodeURIComponent(tokenInput.value);
            }
          });
        });
      }
    </script>`,
    prefs
  );
}

function messagePage(title, bodyHtml) {
  return pageShell(title, `<h1>${escapeHtml(title)}</h1><p>${bodyHtml}</p><p><a href="/">回首页</a></p>`);
}

function pageShell(title, inner, prefs) {
  prefs = prefs || { fs: 19, dark: false };
  return `<!DOCTYPE html>
<html lang="zh-CN" class="${prefs.dark ? "dark" : ""}" style="--fs:${prefs.fs}px">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root{--fs:19px;--bg:#f7f3ea;--fg:#26221c;--muted:#8a8175;--line:#ddd3c2}
  html.dark{--bg:#16181d;--fg:#c9cdd6;--muted:#7c828f;--line:#2c3038}
  body{margin:0;background:var(--bg);color:var(--fg);
       font-family:"Songti SC","STSong","SimSun",serif}
  main{max-width:760px;margin:0 auto;padding:20px 18px 48px}
  h1{font-size:24px;line-height:1.5;text-align:center;margin:18px 0 8px}
  .meta{text-align:center;color:var(--muted);font-size:13px;margin-bottom:16px}
  .meta a{color:var(--muted)}
  article p{font-size:var(--fs);line-height:1.95;text-indent:2em;margin:0 0 .9em;
            text-align:justify;word-break:break-word}
  .nav{display:flex;justify-content:space-between;margin:20px 0;
       border-top:1px solid var(--line);border-bottom:1px solid var(--line);padding:12px 4px}
  .nav a{color:var(--fg);text-decoration:none;font-size:16px;padding:4px 10px}
  .bar{display:flex;gap:8px;justify-content:flex-end;align-items:center;flex-wrap:wrap;
       padding:8px 0;background:var(--bg)}
  .bar button,.bar-btn{font-size:14px;line-height:1.3;padding:6px 12px;border:1px solid var(--line);
              background:transparent;color:var(--fg);border-radius:6px;cursor:pointer;
              text-decoration:none;font-family:inherit}
  .card{border:1px solid var(--line);border-radius:12px;padding:18px;margin:18px 0}
  .card-title{margin:0 0 12px;font-size:16px}
  .paste-form input{width:100%;box-sizing:border-box;padding:13px 14px;font-size:16px;
              border:1px solid var(--line);border-radius:8px;margin-bottom:10px;
              background:var(--bg);color:var(--fg);font-family:inherit}
  .paste-form .row{display:flex;gap:10px}
  .paste-form button{flex:1;padding:12px;font-size:16px;border-radius:8px;cursor:pointer;
              font-family:inherit}
  .primary{background:#8a6d3b;color:#fff;border:1px solid #8a6d3b}
  html.dark .primary{background:#a8874f;border-color:#a8874f}
  .ghost{background:transparent;color:var(--fg);border:1px solid var(--line)}
  .hist-title{font-size:17px;margin:26px 0 10px}
  details.menu-sec{border-bottom:1px solid var(--line);padding:4px 0}
  details.menu-sec>summary{font-size:17px;font-weight:600;padding:12px 4px;cursor:pointer;list-style:none;display:flex;justify-content:space-between;align-items:center}
  details.menu-sec>summary::-webkit-details-marker{display:none}
  details.menu-sec>summary::after{content:"›";color:var(--muted);font-size:20px;transition:transform .2s}
  details.menu-sec[open]>summary::after{transform:rotate(90deg)}
  details.menu-sec .card{margin:6px 0 14px}
  #drawer-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:55;opacity:0;pointer-events:none;transition:opacity .25s}
  body.drawer-open #drawer-backdrop{opacity:1;pointer-events:auto}
  body.reading #drawer{position:fixed;top:0;left:0;bottom:0;width:min(430px,92vw);z-index:60;
    background:var(--bg);overflow-y:auto;padding:56px 18px 24px;box-sizing:border-box;
    box-shadow:2px 0 18px rgba(0,0,0,.18);transform:translateX(-105%);transition:transform .25s ease}
  body.reading.drawer-open #drawer{transform:translateX(0)}
  body.reading #collapse-btn{display:block;z-index:80;box-shadow:0 2px 10px rgba(0,0,0,.15)}
  #reader-menu-btn{position:fixed;top:12px;left:12px;z-index:80;border:1px solid var(--line);
    background:var(--bg);color:var(--fg);border-radius:8px;padding:5px 10px;cursor:pointer;
    font-size:16px;line-height:1.2;font-family:inherit;box-shadow:0 2px 10px rgba(0,0,0,.15)}
  #reader-panel{position:fixed;top:0;left:0;bottom:0;width:min(360px,92vw);z-index:70;
    background:var(--bg);overflow-y:auto;padding:56px 18px 24px;box-sizing:border-box;
    box-shadow:2px 0 18px rgba(0,0,0,.18);transform:translateX(-105%);transition:transform .25s ease}
  #reader-panel.open{transform:translateX(0)}
  #reader-panel .bar{justify-content:flex-start}
  #reader-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:65;opacity:0;pointer-events:none;transition:opacity .25s}
  #reader-backdrop.open{opacity:1;pointer-events:auto}
  #source-view h1{margin-top:54px}
  #source-view .bar{padding-left:60px;min-height:38px;box-sizing:border-box}
  .hist-item{display:block;padding:12px 4px;color:var(--fg);text-decoration:none;
              border-bottom:1px solid var(--line);font-size:16px;line-height:1.5}
  .clear-link{display:inline-block;margin-top:14px;padding:8px 16px;font-size:14px;
              border-radius:8px;text-decoration:none}
  code{word-break:break-all}
  .resume-tip{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);
              background:rgba(38,34,28,.88);color:#fff;font-size:14px;
              padding:8px 16px;border-radius:999px;pointer-events:none;z-index:10}
  @media (max-width:640px){
    main{padding:12px 14px 40px}
    h1{font-size:20px;margin:14px 0 6px}
    .meta{font-size:12px;line-height:1.7;margin-bottom:12px}
    article p{line-height:1.85}
    .bar{flex-wrap:wrap;justify-content:flex-start;gap:6px;padding:6px 0}
    .bar button,.bar-btn{padding:7px 11px;min-height:34px;font-size:13px}
    .card{padding:14px;border-radius:10px;margin:14px 0}
    .card-title{font-size:15px}
    .paste-form .row{flex-direction:column;gap:8px}
    .paste-form button{width:100%;padding:13px}
    .paste-form input{padding:12px}
    .hist-title{font-size:16px;margin:20px 0 8px}
    .hist-item{padding:12px 2px;font-size:15px}
    .nav{padding:10px 0;margin:16px 0}
    .nav a{font-size:15px;padding:6px 8px}
    body.reading #drawer{width:94vw;padding:52px 14px 20px}
    #source-select{font-size:16px !important}
    #collapse-btn{top:10px;left:10px;padding:8px 12px !important}
  }
</style>
</head>
<body><main>${inner}</main></body>
</html>`;
}

function htmlResponse(html, status = 200, extraHeaders) {
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  for (const [k, v] of Object.entries(extraHeaders || {})) {
    if (Array.isArray(v)) v.forEach((item) => headers.append(k, item));
    else headers.set(k, v);
  }
  return new Response(html, { status, headers });
}

function parseCookies(request) {
  const out = {};
  const raw = request.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function parseHistory(raw) {
  try {
    const arr = JSON.parse(raw || "[]");
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((h) => h && typeof h.t === "string" && typeof h.u === "string")
      .map((h) => ({
        t: h.t,
        u: h.u,
        r: typeof h.r === "number" && h.r > 0 && h.r < 1 ? h.r : 0,
      }))
      .slice(0, 5);
  } catch {
    return [];
  }
}

function clampFs(n) {
  if (!Number.isFinite(n)) return 19;
  return Math.min(28, Math.max(14, n));
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(s) {
  return escapeHtml(s).replace(/'/g, "&#39;");
}
