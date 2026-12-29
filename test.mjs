import worker from "./worker.js";

const pages = {
  "https://www.example.com/375/333333.html": `<!DOCTYPE html><html><head><meta charset="utf-8"><title>第1章 测试-某书-得奇小说网</title></head><body>
    <div class="topnav"><a href="/">首页</a> 广告广告</div>
    <div>首页 &gt; 仙侠 &gt; 某书</div>
    <div class="card"><h1>第1章 测试</h1>
    <p>第1章 测试</p>
    <p>这是第一页的第一段，内容足够长用来验证提取。</p>
    <script>var ad=1;</script>
    <p>请收藏本站，唯一网址 www.example.com</p>
    <p>这是第一页的第二段，&ldquo;带引号&rdquo;和&nbsp;空格。</p>
    </div>
    <div class="nav"><a href="/375/333332.html">上一章</a><a href="/375/#dir">目录</a><a href="/375/333333-2.html">下一页</a></div>
    <h2>猜你喜欢</h2><a href="/1/">推荐书</a>
  </body></html>`,
  "https://www.example.com/375/333333-2.html": `<!DOCTYPE html><html><head><meta charset="utf-8"><title>第1章 测试-某书</title></head><body>
    <div class="card"><h1>第1章 测试</h1>
    <p>这是第一页的第二段，&ldquo;带引号&rdquo;和&nbsp;空格。</p>
    <p>这是第二页的内容，分页合并应该包含这一段。</p></div>
    <div class="nav"><a href="/375/333333.html">上一页</a><a href="/375/#dir">目录</a><a href="/375/333333-3.html">下一页</a></div>
  </body></html>`,
  "https://www.example.com/375/333333-3.html": `<!DOCTYPE html><html><head><meta charset="utf-8"><title>第1章 测试-某书</title></head><body>
    <div class="card"><h1>第1章 测试</h1>
    <p>这是最后一页的结尾段落。</p></div>
    <div class="nav"><a href="/375/333333-2.html">上一页</a><a href="/375/#dir">目录</a><a href="/375/333334.html">下一章</a></div>
    <h2>猜你喜欢</h2><p>推荐区不该出现</p>
  </body></html>`,
};

globalThis.fetch = async (url) => {
  const html = pages[String(url)];
  if (!html) return new Response("not found", { status: 404 });
  return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
};

function assert(cond, msg) {
  if (!cond) { console.error("FAIL:", msg); process.exit(1); }
  console.log("ok:", msg);
}

// 1. ?url= 形式，合并 3 页
let res = await worker.fetch(new Request("https://reader.example.com/?url=" + encodeURIComponent("https://www.example.com/375/333333.html")), {});
let text = await res.text();
assert(res.status === 200, "status 200");
assert(text.includes("已合并 3 页"), "merged 3 pages");
assert(text.includes("第一页的第一段"), "page1 content");
assert(text.includes("第二页的内容"), "page2 content");
assert(text.includes("最后一页的结尾段落"), "page3 content");
assert(!text.includes("请收藏本站"), "junk line removed");
assert(!text.includes("推荐区不该出现"), "recommendation excluded");
assert(!text.includes("广告广告"), "topnav excluded");
assert((text.match(/第一页的第二段/g) || []).length === 1, "boundary duplicate deduped");
assert(text.includes("url=" + encodeURIComponent("https://www.example.com/375/333334.html")), "next chapter via worker");
assert(text.includes("url=" + encodeURIComponent("https://www.example.com/375/333332.html")), "prev chapter via worker");

// 2. 路径直拼形式
res = await worker.fetch(new Request("https://reader.example.com/https://www.example.com/375/333333.html"), {});
text = await res.text();
assert(res.status === 200 && text.includes("已合并 3 页"), "path style works");

// 3. 首页粘贴 UI
res = await worker.fetch(new Request("https://reader.example.com/"), {});
text = await res.text();
assert(text.includes("把章节 / 目录 / 文章地址粘贴到这里"), "homepage paste input");
assert(text.includes("从剪贴板粘贴"), "clipboard button");
assert(text.includes("还没有记录"), "no history section when empty");

// 3b. 阅读页也有粘贴入口
res = await worker.fetch(new Request("https://reader.example.com/?url=" + encodeURIComponent("https://www.example.com/375/333333.html")), {});
text = await res.text();
assert(text.includes("换一章") && text.includes("粘贴章节地址"), "reader paste box");

// 4. TOKEN 保护
res = await worker.fetch(new Request("https://reader.example.com/?url=" + encodeURIComponent("https://www.example.com/375/333333.html")), { TOKEN: "secret" });
assert(res.status === 401, "token required");
res = await worker.fetch(new Request("https://reader.example.com/?token=secret&url=" + encodeURIComponent("https://www.example.com/375/333333.html")), { TOKEN: "secret" });
assert(res.status === 200, "token accepted");

// 5. 字号/夜间 Cookie：服务端直接按保存值渲染，下一章不用重调
res = await worker.fetch(new Request("https://reader.example.com/?url=" + encodeURIComponent("https://www.example.com/375/333333.html"), {
  headers: { cookie: "fs=24; dark=1" },
}), {});
text = await res.text();
assert(text.includes('style="--fs:24px"'), "font size from cookie rendered");
assert(text.includes('class="dark"'), "dark mode from cookie rendered");
assert(text.includes("document.cookie='fs='"), "adj writes cookie");

// 6. 历史记录：读章节后写 Cookie，首页显示最近 5 条
const setCookie = res.headers.get("set-cookie") || "";
assert(setCookie.startsWith("hist="), "history cookie set after reading");
const histCookie = setCookie.split(";")[0];
res = await worker.fetch(new Request("https://reader.example.com/", { headers: { cookie: histCookie } }), {});
text = await res.text();
assert(text.includes("最近阅读") && text.includes("第1章 测试"), "homepage shows history");
assert(text.includes("/?clear=1"), "clear history link");

// 7. 历史超过 5 条只留 5 条
const many = Array.from({ length: 7 }, (_, i) => ({ t: "旧章" + i, u: "https://www.example.com/375/old" + i + ".html" }));
res = await worker.fetch(new Request("https://reader.example.com/", {
  headers: { cookie: "hist=" + encodeURIComponent(JSON.stringify(many)) },
}), {});
text = await res.text();
assert((text.match(/class="hist-item" href="\/\?url=/g) || []).length === 5, "history capped at 5 on homepage");

// 8. 清空历史
res = await worker.fetch(new Request("https://reader.example.com/?clear=1"), {});
assert(res.status === 302 && (res.headers.get("set-cookie") || "").includes("Max-Age=0"), "clear history");

// 9. 通用：笔趣阁式 #content 容器 + <br> 分段
pages["https://www.biquge.example/book/1/100.html"] = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>第100章 风起-某书-笔趣阁</title></head><body>
  <div class="header">导航广告</div>
  <div class="bookname"><h1>第100章 风起</h1></div>
  <div id="content">这是笔趣阁式正文的第一段，写得足够长来通过提取阈值，继续写一些字。<br><br>这是第二段，同样写得足够长，确保容器评分能选中这个正文区域。<br><br>这是第三段，内容继续，风起云涌，江湖夜雨十年灯，写满一行。</div>
  <div class="bottem1"><a href="/book/1/99.html">上一章</a><a href="/book/1/">目录</a><a href="/book/1/101.html">下一章</a></div>
  <div class="recommend">推荐广告不该出现</div>
</body></html>`;
pages["https://www.biquge.example/book/1/101.html"] = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>第101章 云涌-某书</title></head><body>
  <h1>第101章 云涌</h1><div id="content">下一章的正文，不应该被合并进上一章，这里写得足够长。</div>
  <a href="/book/1/100.html">上一章</a><a href="/book/1/102.html">下一章</a>
</body></html>`;
res = await worker.fetch(new Request("https://reader.example.com/?url=" + encodeURIComponent("https://www.biquge.example/book/1/100.html")), {});
text = await res.text();
assert(text.includes("笔趣阁式正文的第一段"), "biquge #content extracted");
assert(!text.includes("推荐广告不该出现"), "biquge recommend excluded");
assert(!text.includes("下一章的正文，不应该被合并"), "next chapter not merged");
assert(text.includes("url=" + encodeURIComponent("https://www.biquge.example/book/1/101.html")), "biquge next chapter link");

// 10. 通用：文章页 article 容器 + 侧栏
pages["https://blog.example/post/42"] = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta property="og:title" content="一篇文章的标题"><title>一篇文章的标题 - 博客</title></head><body>
  <header>站点导航</header>
  <main><article class="post-content"><h1>一篇文章的标题</h1>
  <p>文章正文第一段，讨论一个具体问题，写得足够长来通过正文提取的阈值判断。</p>
  <p>文章正文第二段，继续展开论述，补充细节和例子，让段落长度足够可信。</p>
  <p>文章正文第三段，给出结论，收尾完整，字数也足够多，不会被过滤掉。</p>
  </article></main>
  <aside class="sidebar">侧栏推荐不该出现</aside>
</body></html>`;
res = await worker.fetch(new Request("https://reader.example.com/?url=" + encodeURIComponent("https://blog.example/post/42")), {});
text = await res.text();
assert(text.includes("文章正文第一段"), "article extracted");
assert(!text.includes("侧栏推荐不该出现"), "sidebar excluded");

// 11. 通用：「下一页」其实是下一章（标题不同）时不误合并
pages["https://novel.example/9/500.html"] = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>第500章 甲</title></head><body>
  <h1>第500章 甲</h1><div id="content">第五百章的正文内容，写得足够长，确保能被正常提取出来阅读。</div>
  <a href="/9/499.html">上一章</a><a href="/9/501.html">下一页</a>
</body></html>`;
pages["https://novel.example/9/501.html"] = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>第501章 乙</title></head><body>
  <h1>第501章 乙</h1><div id="content">第五百零一章的正文，不该合并，写得足够长来做对照验证。</div>
  <a href="/9/500.html">上一章</a><a href="/9/502.html">下一章</a>
</body></html>`;
res = await worker.fetch(new Request("https://reader.example.com/?url=" + encodeURIComponent("https://novel.example/9/500.html")), {});
text = await res.text();
assert(text.includes("第五百章的正文"), "chapter 500 content");
assert(!text.includes("第五百零一章的正文"), "mislabeled next-page not merged");
assert(text.includes("已合并 1 页"), "only 1 page merged");

// 12. 通用：目录页渲染章节列表
pages["https://www.biquge.example/book/1/"] = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>某书最新章节</title></head><body>
  <h1>某书</h1><div class="intro">简介一段。</div>
  <div id="list"><dl>${Array.from({ length: 20 }, (_, i) => `<dd><a href="/book/1/${100 + i}.html">第${100 + i}章 标题${i}</a></dd>`).join("")}</dl></div>
</body></html>`;
res = await worker.fetch(new Request("https://reader.example.com/?url=" + encodeURIComponent("https://www.biquge.example/book/1/")), {});
text = await res.text();
assert(text.includes("共 20 章"), "toc page detected");
assert(text.includes("第119章 标题19"), "toc lists chapters");
assert(text.includes("筛选章节"), "toc filter box");

// 13. GBK 编码站
{
  const head = Buffer.from('<!DOCTYPE html><html><head><meta charset="gbk"><title>GBK</title></head><body><h1>GBK</h1><div id="content">', "latin1");
  const zhongwen = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // 中文
  const tail = Buffer.from('</div><a href="/2.html">下一章</a></body></html>', "latin1");
  const body = Buffer.concat([head, zhongwen, zhongwen, zhongwen, zhongwen, zhongwen, zhongwen, zhongwen, zhongwen, tail]);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => String(url).includes("gbk.example")
    ? new Response(body, { status: 200, headers: { "content-type": "text/html; charset=gbk" } })
    : origFetch(url);
  res = await worker.fetch(new Request("https://reader.example.com/?url=" + encodeURIComponent("https://gbk.example/1.html")), {});
  text = await res.text();
  globalThis.fetch = origFetch;
  assert(text.includes("中文中文"), "gbk decoded");
}

// 14. 书源：选择器型（仿快眼看书规则）
const selectorSource = {
  bookSourceName: "测试选择器源",
  bookSourceUrl: "http://www.booksky.example/",
  searchUrl: "http://www.booksky.example/search.php?searchkey={{key}}",
  ruleSearch: {
    author: "class.info@tag.span.1@text",
    bookList: "class.librarylist@tag.li",
    bookUrl: "class.info@tag.span.0@tag.a@href",
    lastChapter: "class.last@tag.a@text",
    name: "class.info@tag.span.0@tag.a@text",
  },
  ruleBookInfo: { author: "class.novelinfo-l@tag.li.0@text##作者：", name: "class.w-left@tag.h1@text" },
  ruleToc: { chapterList: "class.fulldir@tag.ul@tag.li@tag.a", chapterName: "text", chapterUrl: "href" },
  ruleContent: { content: "id.chaptercontent@textNodes" },
};
pages["http://www.booksky.example/search.php?searchkey=%E6%B5%8B%E8%AF%95%E4%B9%A6"] = `<html><body><ul class="librarylist">
  <li><div class="info"><span><a href="/book/1/">测试书</a></span><span>某作者</span></div>
  <div class="last"><a href="/book/1/9.html">第9章 最新</a></div></li></ul></body></html>`;
pages["http://www.booksky.example/book/1/"] = `<html><body>
  <div class="w-left"><h1>测试书</h1></div>
  <div class="novelinfo-l"><ul><li>作者：某作者</li></ul></div>
  <div class="fulldir"><ul>
    <li><a href="/book/1/1.html">第1章 起</a></li>
    <li><a href="/book/1/2.html">第2章 承</a></li>
  </ul></div></body></html>`;
pages["http://www.booksky.example/book/1/1.html"] = `<html><body><div id="chaptercontent">第一段正文，写得足够长。<br><br>第二段正文，继续写。</div></body></html>`;

async function api(path, body) {
  const r = await worker.fetch(new Request("https://reader.example.com" + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }), {});
  return { status: r.status, data: await r.json() };
}
let apiRes = await api("/api/sources/search", { source: selectorSource, key: "测试书" });
assert(apiRes.data.books?.[0]?.name === "测试书", "source search name");
assert(apiRes.data.books[0].author === "某作者", "source search author");
assert(apiRes.data.books[0].bookUrl === "http://www.booksky.example/book/1/", "source search bookUrl");
apiRes = await api("/api/sources/book", { source: selectorSource, bookUrl: "http://www.booksky.example/book/1/" });
assert(apiRes.data.book.chapters.length === 2, "source toc chapters");
assert(apiRes.data.book.author === "某作者", "source book author");
apiRes = await api("/api/sources/content", { source: selectorSource, chapterUrl: "http://www.booksky.example/book/1/1.html" });
assert(apiRes.data.content.paragraphs.join("").includes("第一段正文"), "source content");

// 15. 书源：JSONPath 型（仿番茄规则）
const jsonSource = {
  bookSourceName: "测试JSON源",
  bookSourceUrl: "https://fanqie.example",
  searchUrl: "https://api.example/search?q={{key}}&offset={{(page-1)*10}}",
  ruleSearch: {
    author: "$.author", bookList: "$.data.ret_data[*]",
    bookUrl: "https://fanqie.example/api/book/info?bookId={{$.book_id}}",
    name: "$.title##</?em>",
  },
  ruleBookInfo: { name: "$.data.bookName", author: "$.data.author", tocUrl: "https://fanqie.example/api/dir?bookId={{$.data.bookId}}" },
  ruleToc: { chapterList: "$.data.chapterListWithVolume[*][*]", chapterName: "$.title", chapterUrl: "https://fanqie.example/reader/{{$.itemId}}" },
  ruleContent: { content: "$.data.content" },
};
pages["https://api.example/search?q=%E6%B5%8B%E8%AF%95%E4%B9%A6&offset=0"] =
  JSON.stringify({ data: { ret_data: [{ title: "<em>测试</em>书", author: "作者甲", book_id: "123" }] } });
pages["https://fanqie.example/api/book/info?bookId=123"] =
  JSON.stringify({ data: { bookName: "测试书", author: "作者甲", bookId: "123" } });
pages["https://fanqie.example/api/dir?bookId=123"] =
  JSON.stringify({ data: { chapterListWithVolume: [[{ title: "第1章", itemId: "9001" }, { title: "第2章", itemId: "9002" }]] } });
pages["https://fanqie.example/reader/9001"] =
  JSON.stringify({ data: { content: "JSON源正文第一段。\n第二段。" } });
apiRes = await api("/api/sources/search", { source: jsonSource, key: "测试书" });
assert(apiRes.data.books?.[0]?.name === "测试书", "json source search");
assert(apiRes.data.books[0].bookUrl.includes("bookId=123"), "json source bookUrl template");
apiRes = await api("/api/sources/book", { source: jsonSource, bookUrl: "https://fanqie.example/api/book/info?bookId=123" });
assert(apiRes.data.book.chapters.length === 2, "json source toc");
apiRes = await api("/api/sources/content", { source: jsonSource, chapterUrl: "https://fanqie.example/reader/9001" });
assert(apiRes.data.content.paragraphs.join("").includes("JSON源正文"), "json source content");

// 16. 书源：@js 规则 + jsLib + java.md5Encode
const jsSource = {
  bookSourceName: "测试JS源",
  bookSourceUrl: "https://js.example",
  jsLib: "function sign(s){ return java.md5Encode(s + 'salt'); }",
  searchUrl: "@js:'https://js.example/search?q=' + key + '&sign=' + sign(key)",
  ruleSearch: { bookList: "$.list[*]", name: "$.name@js:result + '·JS'", author: "$.author", bookUrl: "$.url" },
  ruleToc: { chapterList: "$.chapters[*]", chapterName: "$.name", chapterUrl: "$.url" },
  ruleContent: { content: "$.content" },
};
{
  // md5("测试书salt") 由实现生成，mock 按通配处理
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith("https://js.example/search")) {
      assert(/sign=[0-9a-f]{32}/.test(u), "js source md5 sign");
      return new Response(JSON.stringify({ list: [{ name: "测试书", author: "乙", url: "https://js.example/book/1" }] }),
        { headers: { "content-type": "application/json" } });
    }
    return origFetch(url, opts);
  };
  apiRes = await api("/api/sources/search", { source: jsSource, key: "测试书" });
  globalThis.fetch = origFetch;
  assert(apiRes.data.books?.[0]?.name === "测试书·JS", "js source search");
}

// 17. 书源合集导入 + 兼容分级
pages["https://shuyuan.example/import/abc"] = JSON.stringify([
  selectorSource,
  { bookSourceName: "信息源", bookSourceUrl: "x", searchUrl: "@js:java.longToast('hi')", ruleSearch: {}, ruleContent: {} },
  { ...jsonSource, bookSourceName: "加密源", jsLib: "Packages.java.util.Base64.getDecoder()" },
]);
apiRes = await api("/api/sources/import", { url: "https://shuyuan.example/import/abc" });
assert(apiRes.data.count === 3, "collection import count");
assert(apiRes.data.sources[0].level === "可用", "classify ok");
assert(apiRes.data.sources[1].level === "不支持", "classify info source");
assert(apiRes.data.sources[2].level === "部分", "classify packages source");
apiRes = await api("/api/sources/search", { collectionId: apiRes.data.collectionId, sourceIndex: 0, key: "测试书" });
assert(apiRes.data.books?.length === 1, "search via collection");

// 18. 首页有书源导入区
res = await worker.fetch(new Request("https://reader.example.com/"), {});
text = await res.text();
assert(text.includes("导入书源") && text.includes("import-url"), "homepage source import UI");

// 19. 特殊站分页：【下一页】写法 + 下页标题带书名后缀
pages["https://special.example/book/10/100.html"] = `<html><head><title>第100章 风起-某书</title></head><body>
  <h1>第100章 风起</h1><div id="content">特殊站第一页正文，写得足够长来通过提取判断，继续补充字数。</div>
  <a href="/book/10/99.html">上一章</a><a href="/book/10/100_2.html">【下一页】</a><a href="/book/10/101.html">下一章</a>
</body></html>`;
pages["https://special.example/book/10/100_2.html"] = `<html><head><title>某书 第100章 风起(2)</title></head><body>
  <h1>某书 第100章 风起</h1><div id="content">特殊站第二页正文，同样写得足够长，确保合并成功被验证。</div>
  <a href="/book/10/99.html">上一章</a><a href="/book/10/101.html">下一章</a>
</body></html>`;
pages["https://special.example/book/10/101.html"] = `<html><body><h1>第101章 云涌</h1>
  <div id="content">下一章正文不该合并，写得足够长来做对照验证用。</div>
  <a href="/book/10/102.html">下一章</a></body></html>`;
res = await worker.fetch(new Request("https://reader.example.com/?url=" + encodeURIComponent("https://special.example/book/10/100.html")), {});
text = await res.text();
assert(text.includes("特殊站第二页正文"), "symbol next-page merged");
assert(!text.includes("下一章正文不该合并"), "special next chapter not merged");
assert(text.includes("已合并 2 页"), "special merged 2 pages");

// 20. 特殊站分页：只有数字分页 1 2 3，没有「下一页」字样
pages["https://num.example/read/55.html"] = `<html><body><h1>第55章 数字分页</h1>
  <div id="content">数字分页第一页正文，写得足够长来通过提取判断标准。</div>
  <div class="pages"><a href="/read/55.html">1</a><a href="/read/55-2.html">2</a><a href="/read/55-3.html">3</a></div>
  <a href="/read/56.html">下一章</a></body></html>`;
pages["https://num.example/read/55-2.html"] = `<html><body><h1>第55章 数字分页</h1>
  <div id="content">数字分页第二页正文，同样写得足够长来验证合并。</div>
  <div class="pages"><a href="/read/55.html">1</a><a href="/read/55-2.html">2</a><a href="/read/55-3.html">3</a></div>
  <a href="/read/56.html">下一章</a></body></html>`;
pages["https://num.example/read/55-3.html"] = `<html><body><h1>第55章 数字分页</h1>
  <div id="content">数字分页第三页正文，结尾部分写得足够长来验证。</div>
  <div class="pages"><a href="/read/55.html">1</a><a href="/read/55-2.html">2</a><a href="/read/55-3.html">3</a></div>
  <a href="/read/56.html">下一章</a></body></html>`;
res = await worker.fetch(new Request("https://reader.example.com/?url=" + encodeURIComponent("https://num.example/read/55.html")), {});
text = await res.text();
assert(text.includes("数字分页第三页正文"), "numbered pagination merged");
assert(text.includes("已合并 3 页"), "numbered merged 3 pages");

// 21. 「下一页」其实是下一章（章节号不同）不误合并
pages["https://tricky.example/7/200.html"] = `<html><body><h1>第200章 甲</h1>
  <div id="content">第二百章正文，写得足够长来通过提取判断标准啊。</div>
  <a href="/7/201.html">下一页</a></body></html>`;
pages["https://tricky.example/7/201.html"] = `<html><body><h1>第201章 乙</h1>
  <div id="content">第二百零一章正文，不该被合并进来，写得足够长。</div>
  <a href="/7/202.html">下一章</a></body></html>`;
res = await worker.fetch(new Request("https://reader.example.com/?url=" + encodeURIComponent("https://tricky.example/7/200.html")), {});
text = await res.text();
assert(!text.includes("第二百零一章正文"), "chapter-number guard");
assert(text.includes("已合并 1 页"), "guard merged 1 page");

// 22. 书源没写 nextContentUrl，通用下一页识别兜底；走完停在下一章地址
const pagedSource = {
  bookSourceName: "分页源",
  bookSourceUrl: "https://paged.example",
  searchUrl: "https://paged.example/search?q={{key}}",
  ruleSearch: { bookList: "class.list@tag.li", name: "tag.a@text", bookUrl: "tag.a@href" },
  ruleToc: { chapterList: "id.list@tag.a", chapterName: "text", chapterUrl: "href" },
  ruleContent: { content: "id.content@textNodes" },
};
pages["https://paged.example/book/1/1.html"] = `<html><body><div id="content">书源分页第一页正文。</div>
  <a href="/book/1/1_2.html">下一页</a><a href="/book/1/2.html">下一章</a></body></html>`;
pages["https://paged.example/book/1/1_2.html"] = `<html><body><div id="content">书源分页第二页正文。</div>
  <a href="/book/1/2.html">下一页</a></body></html>`;
pages["https://paged.example/book/1/2.html"] = `<html><body><div id="content">下一章正文不该合并。</div></body></html>`;
apiRes = await api("/api/sources/content", {
  source: pagedSource,
  chapterUrl: "https://paged.example/book/1/1.html",
  chapterTitle: "第1章 起",
  nextChapterUrl: "https://paged.example/book/1/2.html",
});
assert(apiRes.data.content.paragraphs.join("").includes("书源分页第二页"), "source pagination fallback merged");
assert(!apiRes.data.content.paragraphs.join("").includes("下一章正文不该合并"), "source pagination stops at next chapter");
assert(apiRes.data.content.pages === 2, "source pagination 2 pages");

// 23. JS 解释器：java.ajax 同步写法、模板字符串、回调、循环签名
const interpSource = {
  bookSourceName: "解释器源",
  bookSourceUrl: "https://interp.example",
  jsLib: `
    function buildSign(params) {
      var keys = Object.keys(params).sort();
      var s = "";
      for (var i = 0; i < keys.length; i++) { s += keys[i] + "=" + params[keys[i]] + "&"; }
      return java.md5Encode(s + "key123");
    }
    function cleanName(n) { return n.replace(/<[^>]+>/g, "").trim(); }
  `,
  searchUrl: "@js:var p = {q: key, page: page}; 'https://interp.example/api/search?q=' + encodeURIComponent(key) + '&sign=' + buildSign(p)",
  ruleSearch: {
    bookList: "@js:var data = JSON.parse(java.ajax('https://interp.example/api/list')); data.books.filter(function(b){ return b.score > 5; })",
    name: "$.title@js:cleanName(result)",
    author: "$.author",
    bookUrl: "@js:'https://interp.example/book/' + JSON.parse(result).id",
  },
  ruleToc: { chapterList: "$.chapters[*]", chapterName: "$.name", chapterUrl: "$.url" },
  ruleContent: {
    content: "@js:var d = JSON.parse(result); d.paras.map(function(p){ return p.replace(/广告/g, ''); }).join('\\n')",
  },
};
{
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith("https://interp.example/api/search")) {
      assert(/sign=[0-9a-f]{32}/.test(u), "interp sign loop");
      return new Response(JSON.stringify({ ok: 1 }), { headers: { "content-type": "application/json" } });
    }
    if (u === "https://interp.example/api/list") {
      return new Response(JSON.stringify({ books: [
        { id: 1, title: "<b>好书</b>", author: "甲", score: 9 },
        { id: 2, title: "烂书", author: "乙", score: 3 },
      ] }), { headers: { "content-type": "application/json" } });
    }
    if (u === "https://interp.example/chapter/1") {
      return new Response(JSON.stringify({ paras: ["第一段广告内容", "第二段"] }),
        { headers: { "content-type": "application/json" } });
    }
    return origFetch(url, opts);
  };
  // bookList 的 @js 拿到的是搜索响应，规则里再 ajax 拉列表
  apiRes = await api("/api/sources/search", { source: interpSource, key: "好书" });
  assert(apiRes.data.books?.length === 1, "interp filter callback");
  assert(apiRes.data.books[0].name === "好书", "interp cleanName regex");
  assert(apiRes.data.books[0].bookUrl === "https://interp.example/book/1", "interp bookUrl js");
  apiRes = await api("/api/sources/content", { source: interpSource, chapterUrl: "https://interp.example/chapter/1" });
  assert(apiRes.data.content.paragraphs.join("").includes("第一段内容"), "interp content map replace");
  globalThis.fetch = origFetch;
}

// 24. 信息类书源搜索给出人话提示，不去抓它返回的宣传网址
apiRes = await api("/api/sources/search", {
  source: {
    bookSourceName: "墨辰整理书源系列7.5版",
    bookSourceUrl: "墨辰整理书源大全",
    searchUrl: "@js:'https://space.bilibili.com/000000000'",
    ruleSearch: {},
    ruleContent: {},
  },
  key: "测试书",
});
assert(apiRes.status === 502 && apiRes.data.error.includes("信息/发现类书源"), "info source friendly error");

// 25. 得奇式 @css 规则 + :contains(下一页) 分页合并
{
  const origFetch = globalThis.fetch;
  const page = (body, next) => `<html><body><div class="con"><h1>第1章</h1>${body}</div>` +
    `<div class="prenext"><a href="/prev.html">上一章</a>${next}</div></body></html>`;
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u === "https://deqi.example/1/100.html") {
      return new Response(page("<p>第一页正文段落，内容足够长用来测试合并。</p>",
        '<a href="/1/100-2.html">下一页</a>'), { headers: { "content-type": "text/html" } });
    }
    if (u === "https://deqi.example/1/100-2.html") {
      return new Response(page("<p>第二页正文段落，同样足够长用来测试。</p>",
        '<a href="/1/101.html">下一章</a>'), { headers: { "content-type": "text/html" } });
    }
    return origFetch(url, opts);
  };
  apiRes = await api("/api/sources/content", {
    source: {
      bookSourceName: "得奇小说（优+++）",
      bookSourceUrl: "https://deqi.example",
      ruleContent: {
        content: "@css:div.con p@text",
        nextContentUrl: "@css:div.prenext a:contains(下一页)@href",
      },
    },
    chapterUrl: "https://deqi.example/1/100.html",
    nextChapterUrl: "https://deqi.example/1/101.html",
  });
  assert(apiRes.data.content?.pages === 2, "deqi @css merged 2 pages");
  assert(apiRes.data.content.paragraphs.join("").includes("第二页正文"), "deqi @css page2 included");
  globalThis.fetch = origFetch;
}

console.log("ALL TESTS PASSED");
