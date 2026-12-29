import type { Metadata } from "next";
import Link from "next/link";
import { LandingFooter } from "@/components/landing/LandingFooter";
import { LandingNav } from "@/components/landing/LandingNav";
import { SponsorContactForm } from "@/components/landing/SponsorContactForm";
import { buildMetadata } from "@/lib/metadata";
import { resolveLang } from "@/lib/i18n";

const i18n = {
  en: {
    title: "Sponsors & Partners",
    desc: "Thank you to the sponsors and partners supporting DBX through funding, resources, services, and collaboration.",
    sponsorsTitle: "❤️ Sponsors",
    partnersTitle: "🤝 Partners",
    modelflareSponsorDesc: "Modelflare is a full-capacity model API platform operated by Havenbyte LLC (a US company), giving developers stable, low-cost access to GPT, Claude, Gemini, Grok and 80+ other models including image and video through one gateway, with corporate partnerships and invoicing available. Eligible OpenAI-priced priority, stable and premium groups come with daily cache hit guarantees of 65%, 75% and 85%, with the platform crediting any shortfall. A single US$20 top-up unlocks the 0.015x GPT deal group, and a single US$50 top-up unlocks the 0.03x Claude deal group. Register through the partner link to claim a $0.25 bonus.",
    modelflareSponsorAction: "Visit",
    apinebulaSponsorDesc: "APINebula is an enterprise-grade AI aggregation platform from Galaxy Recording Bureau, giving developers, teams, and enterprises stable, cost-effective access to Claude, GPT, Gemini, and other full-capacity models through one API, from as low as 60% of list price, with high concurrency, formal contracts, corporate payment, and invoicing. Register through the partner link and enter promo code \"DBX\" when topping up for 10% off.",
    apinebulaSponsorAction: "Visit",
    qiniuSponsorDesc: "Qiniu Cloud provides DBX with object storage, CDN, and other cloud infrastructure resources.",
    qiniuSponsorAction: "Visit",
    rainyunSponsorDesc: "RainYun is a cloud service provider offering cloud servers, physical servers, game hosting, and developer-friendly infrastructure services.",
    rainyunSponsorAction: "Visit",
    jumpserverSponsorDesc: "JumpServer is a widely popular open-source bastion host.",
    jumpserverSponsorAction: "Visit",
    easysearchSponsorDesc: "Easysearch is an enterprise-grade distributed search engine compatible with Elasticsearch APIs, combining full-text, vector, geospatial search, real-time analytics, and AI capabilities in one platform.",
    easysearchSponsorAction: "Visit",
    trustasiaSponsorDesc: "TrustAsia provides cloud-based code signing service for DBX, enabling trusted software through automated CI/CD builds.",
    trustasiaSponsorAction: "Visit",
    astraflowSponsorDesc: "UCloud is the first public cloud provider listed on China's STAR Market, with 28 global regions for cloud hosting, databases, and CDN; its AstraFlow platform offers one-click access to 200+ mainstream LLMs.",
    astraflowSponsorAction: "Visit",
    modelgoSponsorDesc: "ModelGo gives you access to Claude, GPT, Gemini, DeepSeek and the latest image, speech and video models with one API key. It supports the OpenAI and Anthropic APIs and works with Claude Code, Codex and Cursor. ModelGo offers 99.99% uptime and 24/7 support. Track costs per request, monitor usage on a dashboard, set budgets and cap spending. 🎁 Sign up for 50% off DeepSeek V4.1 Flash 1214 and earn up to $25 in bonus credit on your first top-up.",
    modelgoSponsorAction: "Visit",
    x6aiSponsorDesc: "x6.ai connects Claude, GPT, Gemini, Grok, and 100+ mainstream models with a single API key, with a guaranteed cache hit rate of at least 91%. The client signs in with one click and needs no configuration; membership starts at $5/month and supports Alipay, Visa, and Mastercard. Register through the partner link for 20%-off and 10%-off coupons. Message customer service \"dbx\" to claim $1.",
    x6aiSponsorAction: "Visit",
    packyapiSponsorDesc: "Access leading AI models with one endpoint and one API key.",
    packyapiSponsorAction: "Visit",
    shengsuanyunSponsorDesc: "Shengsuanyun is an AI-scale execution platform whose enterprise gateway provides unified access to 300+ mainstream models, compatible with the OpenAI, Anthropic, and Gemini protocols. Register through the DBX channel link to get a ¥7 new-user trial credit.",
    shengsuanyunSponsorAction: "Visit",
    workaiderSponsorDesc: "WorkAider is an AI API relay with genuine, undiluted models and transparent billing multipliers, directly reachable from mainland China without a VPN. One API entry point covers the GPT, Claude, Gemini and Grok families, with GPT billing multipliers as low as 0.08x and Claude cache hit rates up to 99.9%. Get an extra ¥5 credit on your first top-up.",
    workaiderSponsorAction: "Visit",
    onepanelSponsorDesc: "1Panel is a modern open-source Linux server management panel and lightweight AI management platform, offering an intuitive web interface for one-stop management of AI agents, local LLMs, websites, databases, containers, files, and more.",
    onepanelSponsorAction: "Visit",
    hualongSponsorDesc: "HuaLongAI is a model API relay built for heavy AI developers, offering 100% official-source Codex and Claude models with transparent token-level billing, enterprise contracts, and invoicing.",
    hualongSponsorAction: "Visit",
    becomeTitle: "Sponsorship inquiries",
    becomeDesc: "If you would like to support DBX with funding, infrastructure, developer tools, or services, tell us about the idea and how to reach you.",
  },
  cn: {
    title: "赞助商与合作伙伴",
    desc: "感谢赞助商与合作伙伴通过资金、资源、服务和协作等方式支持 DBX 持续发展。",
    sponsorsTitle: "❤️ 赞助商",
    partnersTitle: "🤝 合作伙伴",
    modelflareSponsorDesc: "Modelflare 是由美国 LLC 主体 Havenbyte LLC 运营的满血模型 API 平台，为开发者提供稳定、低成本的大模型接入服务，一个 Key 接入 GPT、Claude、Gemini、Grok 及图像、视频等 80+ 全球 SOTA 模型，支持全球（含中国大陆）正规商务合作、企业咨询与开票。部分 OpenAI 价格的优先、稳定和高级分组提供每日 65%、75%、85% 的缓存命中率保障，未达标由平台补偿差额。单笔充值 US$20 解锁 0.015 倍价格的 GPT 特惠分组，单笔充值 US$50 解锁 0.03 倍价格的 Claude 特惠分组。通过专属链接注册领 0.25 美金。",
    modelflareSponsorAction: "访问",
    apinebulaSponsorDesc: "APINebula 是银河录像局旗下的企业级 AI 聚合平台，背靠大平台资源，面向开发者、团队与企业用户提供稳定、高性价比的大模型 API 接入服务。平台聚合 Claude、GPT、Gemini 等主流满血模型，一个接口接入全球顶尖 AI 大模型，价格低至 0.6 折起，支持企业级高并发、正式合同、对公打款与开票。通过专属链接注册，充值时填写“DBX”优惠码可享九折优惠。",
    apinebulaSponsorAction: "访问",
    qiniuSponsorDesc: "七牛云为 DBX 提供对象存储、CDN 等云基础设施资源支持。",
    qiniuSponsorAction: "访问",
    rainyunSponsorDesc: "雨云是面向开发者和站长的云服务提供商，提供云服务器、物理服务器、游戏云和配套基础设施服务。",
    rainyunSponsorAction: "访问",
    jumpserverSponsorDesc: "广受欢迎的开源堡垒机",
    jumpserverSponsorAction: "访问",
    easysearchSponsorDesc: "Easysearch 是一款企业级分布式搜索引擎，兼容 ES API、融合全文检索、向量检索、地理空间位置检索、实时分析与 AI 能力，为企业提供统一的数据检索与智能分析基础设施。",
    easysearchSponsorAction: "访问",
    trustasiaSponsorDesc: "由 TrustAsia 提供代码签名云签服务，实现 CICD 自动化构建可信软件。",
    trustasiaSponsorAction: "访问",
    astraflowSponsorDesc: "UCloud 优刻得是国内首家公有云科创板上市公司，覆盖国内、亚洲、欧洲、北美等 28 个地域的云主机、数据库、CDN 等服务，注册享新客优惠 0.9 折起；星图 AstraFlow 大模型平台支持主流 200+ 大模型一键调用。",
    astraflowSponsorAction: "访问",
    modelgoSponsorDesc: "ModelGo 是一站式 AI 模型聚合平台，一个 API Key 即可调用 Claude、GPT、Gemini、DeepSeek 等热门模型和最新的图片、语音、视频多模态模型。兼容 OpenAI 和 Anthropic 协议，无缝接入 Claude Code、Codex、Cursor 等工具。服务可用性达 99.99%，提供 7×24 小时技术支持。调用费用逐笔可查，提供可视化看板，支持预算与消费上限管理。🎁 注册即享最新版 DeepSeek V4.1 Flash 1214 五折优惠，首次充值最高还可获得 25 美元奖励。",
    modelgoSponsorAction: "访问",
    x6aiSponsorDesc: "x6.ai 一个 Key 直连 Claude、GPT、Gemini、Grok 及国产主流模型等 100+ 模型，缓存命中保底 91%；客户端一键下载登录、免配置，会员 $5/月起，支持支付宝、Visa、万事达。通过专属链接注册，送 8 折、9 折优惠券。私信客服“dbx”领取 1 刀。",
    x6aiSponsorAction: "访问",
    packyapiSponsorDesc: "稳定高效的 API 中转服务商，一句话接入主流大模型。",
    packyapiSponsorAction: "访问",
    shengsuanyunSponsorDesc: "胜算云（Shengsuanyun）是 AI 规模化执行平台，企业级网关一站式接入全球 300+ 主流大模型，兼容 OpenAI、Anthropic、Gemini 协议。通过 DBX 专属渠道注册，即享 7 元新人体验额度。",
    shengsuanyunSponsorAction: "访问",
    workaiderSponsorDesc: "WorkAider AI API 中转站，模型绝不掺水、倍率明明白白，国内直连无需翻墙。一个 API 入口轻松调用 GPT、Claude、Gemini、Grok 四大主流模型系列：GPT 计费倍率低至 0.08×，Claude 缓存命中率高达 99.9%，首次充值额外赠送 5 元额度。",
    workaiderSponsorAction: "访问",
    onepanelSponsorDesc: "1Panel 是现代化的开源 Linux 服务器运维管理面板与轻量级 AI 管理平台，提供直观易用的 Web 界面，支持 AI 智能体、本地大模型、网站、数据库、容器、文件等核心场景的一站式管理。",
    onepanelSponsorAction: "访问",
    hualongSponsorDesc: "HuaLongAI（华龙算力）是面向重度 AI 开发者的模型 API 中转服务商，主营 Codex 与 Claude 系列模型，100% 官方源直供、不掺假；计费透明，Token 级账单可逐笔核验，支持企业合同与发票。",
    hualongSponsorAction: "访问",
    becomeTitle: "赞助合作",
    becomeDesc: "如果你愿意通过资金、基础设施、开发工具或服务资源支持 DBX，请留下联系方式和合作说明。",
  },
};

export async function generateMetadata({ params }: { params: Promise<{ lang: string }> }): Promise<Metadata> {
  const { lang } = await params;
  const locale = resolveLang(lang);
  const t = i18n[locale];

  return buildMetadata({
    title: t.title,
    description: t.desc,
    path: `/${locale}/sponsors`,
    lang: locale,
  });
}

export default async function SponsorsPage({ params }: { params: Promise<{ lang: string }> }) {
  const { lang } = await params;
  const locale = resolveLang(lang);
  const t = i18n[locale];
  const sponsorItems = [
    {
      name: "APINebula",
      href: "https://apinebula.ai/ref/8b5a4897ead99fda",
      logo: "/sponsors/apinebula-tight.png",
      logoClass: "w-full object-contain",
      description: t.apinebulaSponsorDesc,
      action: t.apinebulaSponsorAction,
    },
    {
      name: "Modelflare",
      href: "https://modelflare.dev/sign-up?utm_source=github&utm_campaign=dbx",
      logo: "/sponsors/modelflare-tight.png",
      logoClass: "w-full object-contain",
      description: t.modelflareSponsorDesc,
      action: t.modelflareSponsorAction,
    },
    {
      name: "HuaLongAI",
      href: "https://dbx.hualong.online/",
      logo: "/sponsors/hualong-tight.png",
      logoClass: "w-full object-contain",
      description: t.hualongSponsorDesc,
      action: t.hualongSponsorAction,
    },
    {
      name: "ModelGo",
      href: "https://modelgo.ai/?utm_source=dbx&utm_medium=sponsorship&utm_campaign=website&utm_adgroup=homepage",
      logo: "/sponsors/modelgo.svg",
      logoClass: "w-full object-contain",
      description: t.modelgoSponsorDesc,
      action: t.modelgoSponsorAction,
    },
    {
      name: "RainYun",
      href: "https://www.rainyun.com/MTE5Mjc4Ng==_",
      logo: "/sponsors/rainyun-tight.png",
      logoClass: "max-h-12 w-auto max-w-full object-contain",
      description: t.rainyunSponsorDesc,
      action: t.rainyunSponsorAction,
    },
    {
      name: "AstraFlow",
      href: "https://www.ucloud.cn/site/active/kuaijiesale.html?ytag=geo_waituo_github_dbx",
      logo: "/sponsors/astraflow-tight.png",
      logoClass: "w-full object-contain",
      description: t.astraflowSponsorDesc,
      action: t.astraflowSponsorAction,
    },
    {
      name: "x6.ai",
      href: "https://console.x6.ai/register?code=EKNZzDPn",
      logo: "/sponsors/x6ai-tight.png",
      logoClass: "w-full object-contain",
      description: t.x6aiSponsorDesc,
      action: t.x6aiSponsorAction,
    },
    {
      name: "PackyCode",
      href: "https://www.packyapi.ai/register?aff=wyDA",
      logo: "/sponsors/packyapi-tight.png",
      logoClass: "w-full object-contain",
      description: t.packyapiSponsorDesc,
      action: t.packyapiSponsorAction,
    },
    {
      name: "WorkAider",
      href: "https://sass.huamiangan.ai/",
      logo: "/sponsors/workaider-tight.png",
      logoClass: "w-full object-contain",
      description: t.workaiderSponsorDesc,
      action: t.workaiderSponsorAction,
    },
    {
      name: locale === "cn" ? "胜算云" : "Shengsuanyun",
      href: "https://www.shengsuanyun.com/?from=dbx",
      logo: "/sponsors/shengsuanyun-tight.png",
      logoClass: "w-full object-contain",
      description: t.shengsuanyunSponsorDesc,
      action: t.shengsuanyunSponsorAction,
    },
    {
      name: "TrustAsia",
      href: "https://www.trustasia.com/ssl/trustasia/code-signing",
      logo: "/sponsors/trustasia.png",
      logoClass: "w-full object-contain",
      description: t.trustasiaSponsorDesc,
      action: t.trustasiaSponsorAction,
    },
    {
      name: locale === "cn" ? "七牛云" : "Qiniu Cloud",
      href: "https://www.qiniu.com/",
      logo: "https://www-static.qbox.me/_next/static/media/logo.0fc18feaa621d2068a7180631f742256.jpg",
      logoClass: "max-h-14 w-auto max-w-full object-contain",
      description: t.qiniuSponsorDesc,
      action: t.qiniuSponsorAction,
    },
  ];
  const partnerItems = [
    {
      name: "JumpServer",
      href: "https://www.jumpserver.org/",
      logo: "/sponsors/jumpserver-tight.png",
      logoClass: "w-full object-contain",
      description: t.jumpserverSponsorDesc,
      action: t.jumpserverSponsorAction,
    },
    {
      name: "1Panel",
      href: "https://1panel.cn/",
      logo: "/sponsors/1panel-tight.png",
      logoClass: "w-full object-contain",
      description: t.onepanelSponsorDesc,
      action: t.onepanelSponsorAction,
    },
    {
      name: "Easysearch",
      href: "https://easysearch.cn",
      logo: "/sponsors/easysearch.png",
      logoClass: "w-full object-contain",
      description: t.easysearchSponsorDesc,
      action: t.easysearchSponsorAction,
    },
  ];

  return (
    <main className="min-h-screen bg-landing-bg text-landing-ink">
      <LandingNav lang={locale} active="sponsors" />

      <section className="max-w-[1180px] mx-auto px-6 pt-32 pb-24">
        {/* 视觉隐藏：页面不再展示大标题，但保留语义 landmark 与 SEO */}
        <h1 className="sr-only">{t.title}</h1>
        <p className="mx-auto max-w-[700px] text-center text-landing-muted text-lg leading-relaxed">{t.desc}</p>

        <h2 className="mt-10 text-2xl font-[760]">{t.sponsorsTitle}</h2>
        <div className="mt-5 grid grid-cols-2 gap-5 max-[900px]:grid-cols-1">
          {sponsorItems.map((sponsor) => (
            <Link key={sponsor.name} href={sponsor.href} target="_blank" rel="noopener noreferrer" className="flex flex-col justify-center rounded-xl border border-landing-line bg-landing-panel p-6 transition-colors hover:border-landing-blue">
              <div className="flex items-center gap-6 max-[640px]:block">
                <div className="flex h-24 w-44 shrink-0 items-center justify-center rounded-lg bg-white px-5 shadow-[0_10px_30px_rgba(15,23,42,0.08)] max-[640px]:w-max">
                  <img src={sponsor.logo} alt={sponsor.name} className={sponsor.logoClass} />
                </div>
                <div className="min-w-0 max-[640px]:mt-5">
                  <div className="flex items-center gap-x-3">
                    <h3 className="text-2xl font-[760]">{sponsor.name}</h3>
                    <span className="landing-inline-link ml-auto inline-flex shrink-0 items-center gap-[7px] text-sm font-[650]">
                      {sponsor.action}
                      <span aria-hidden="true">→</span>
                    </span>
                  </div>
                  <p className="mt-2 text-sm leading-[1.7] text-landing-muted">{sponsor.description}</p>
                </div>
              </div>
            </Link>
          ))}
        </div>

        <h2 className="mt-12 text-2xl font-[760]">{t.partnersTitle}</h2>
        <div className="mt-5 grid grid-cols-2 gap-5 max-[900px]:grid-cols-1">
          {partnerItems.map((sponsor) => (
            <Link key={sponsor.name} href={sponsor.href} target="_blank" rel="noopener noreferrer" className="flex flex-col justify-center rounded-xl border border-landing-line bg-landing-panel p-6 transition-colors hover:border-landing-blue">
              <div className="flex items-center gap-6 max-[640px]:block">
                <div className="flex h-24 w-44 shrink-0 items-center justify-center rounded-lg bg-white px-5 shadow-[0_10px_30px_rgba(15,23,42,0.08)] max-[640px]:w-max">
                  <img src={sponsor.logo} alt={sponsor.name} className={sponsor.logoClass} />
                </div>
                <div className="min-w-0 max-[640px]:mt-5">
                  <div className="flex items-center gap-x-3">
                    <h3 className="text-2xl font-[760]">{sponsor.name}</h3>
                    <span className="landing-inline-link ml-auto inline-flex shrink-0 items-center gap-[7px] text-sm font-[650]">
                      {sponsor.action}
                      <span aria-hidden="true">→</span>
                    </span>
                  </div>
                  <p className="mt-2 text-sm leading-[1.7] text-landing-muted">{sponsor.description}</p>
                </div>
              </div>
            </Link>
          ))}
        </div>

        <div className="mt-10 overflow-hidden rounded-xl border border-landing-line bg-landing-panel">
          <div className="border-b border-landing-line px-6 py-5">
            <h2 className="text-xl font-[720]">{t.becomeTitle}</h2>
            <p className="mt-2 max-w-[680px] text-sm leading-[1.7] text-landing-muted">{t.becomeDesc}</p>
          </div>
          <div className="p-6">
            <SponsorContactForm lang={locale} />
          </div>
        </div>
      </section>

      <LandingFooter lang={locale} />
    </main>
  );
}
