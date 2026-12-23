import React, { lazy, Suspense, useEffect, useLayoutEffect, useState } from 'react';
import PublicPage from './PublicPage.jsx';
import PurchaseGuidePage from './PurchaseGuidePage.jsx';
import { GuideTopicsContext } from './PurchaseGuide.jsx';
import QualityToolsPage from './QualityToolsPage.jsx';
import OfficialReference from './OfficialReference.jsx';
import AssistantWidget from './AssistantWidget.jsx';
import AssistantLoading from './AssistantLoading.jsx';
import McpPage from './McpPage.jsx';
import { updatePageMetadata } from './page-metadata.js';
import { MEMBERSHIP_GROUPS } from '@price-comparison/catalog/membership-policy';
import './styles.css';
import './public-catalog.css';
import './quality-tools.css';
import './seo-document.css';
import './purchase-guide.css';

const AdminPage = lazy(() => import('./AdminPage.jsx'));
const AssistantPage = lazy(() => import('./AssistantPage.jsx'));

class AdminRouteBoundary extends React.Component {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  render() {
    if (this.state.failed) return <main className="route-state" role="alert"><h1>管理端加载失败</h1><p>请重新加载页面后再试。</p><a href="/admin">重新加载管理端</a><a href="/">返回公开比价页</a></main>;
    return this.props.children;
  }
}

function currentRoute(guidePages) {
  const pathname = window.location.pathname.replace(/\/+$/, '') || '/';
  if (pathname === '/guide') return 'guide';
  if (pathname.startsWith('/guide/')) return guidePages?.find(page => page.path === pathname) ?? 'public';
  if (pathname === '/admin') return 'admin';
  if (pathname === '/assistant') return 'assistant';
  if (pathname === '/mcp') return 'mcp';
  if (pathname === '/tools' || pathname.startsWith('/tools/')) return 'tools';
  if (pathname.startsWith('/products/')) return pathname;
  return 'public';
}

export default function App({ catalogPage, mcp, PageHeader, guideContent, guideFallback, guideTopics, guidePages, guideHeading }) {
  const [current, setRoute] = useState(() => currentRoute(guidePages));
  const guide = typeof current === 'object' ? current : undefined;
  const route = guide ? 'guide' : current;
  const catalog = route === 'public' && window.location.pathname.replace(/\/$/, '') === catalogPage?.path ? catalogPage : undefined;
  const [assistantEnabled, setAssistantEnabled] = useState(false);
  const [referenceTarget, setReferenceTarget] = useState(null);
  const [catalogPlatform, setCatalogPlatform] = useState(() => new URLSearchParams(window.location.search).get('platform'));
  const [catalogProduct, setCatalogProduct] = useState(null);
  const [guideSubject, setGuideSubject] = useState(null);
  useEffect(() => {
    const onPopState = () => setRoute(currentRoute(guidePages));
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [guidePages]);
  useLayoutEffect(() => {
    document.body.className = route === 'admin' ? 'admin-shell' : route === 'assistant' ? 'assistant-shell' : route === 'tools' ? 'tools-shell' : route === 'guide' ? 'guide-shell' : 'public-shell';
  }, [route]);
  useEffect(() => {
    if (!route.startsWith('/products/')) updatePageMetadata(guide ?? catalog ?? route);
  }, [route, catalog, guide]);
  if (route === 'admin') return <AdminRouteBoundary><Suspense fallback={<main className="route-state" role="status">正在加载管理端…</main>}><AdminPage /></Suspense></AdminRouteBoundary>;
  const header = PageHeader && <PageHeader page={route} />;
  if (route === 'assistant') return <>{header}<Suspense fallback={<AssistantLoading showHeader={!header} />}><AssistantPage showHeader={!header} /></Suspense></>;
  if (route === 'mcp') return <>{header}<McpPage {...mcp} showHeader={!header} /></>;
  const productRoute = /^\/products\/([^/]+)(?:\/features\/([^/]+))?$/.exec(route);
  const membershipKind = productRoute?.[2];
  const invalidProductRoute = route.startsWith('/products/') && (!productRoute || membershipKind !== undefined && !MEMBERSHIP_GROUPS.includes(membershipKind));
  return <>
    {route === 'guide' ? <Suspense fallback={guideFallback ?? <main className="route-state" role="status">正在加载选购指南…</main>}>
      <PurchaseGuidePage heading={guideHeading ?? guide?.heading} catalogPath={catalogPage?.path} onAssistantSubjectChange={setGuideSubject}>{guideContent}</PurchaseGuidePage>
    </Suspense> : route === 'tools' ? <>{header}<QualityToolsPage showHeader={!header} referenceRef={setReferenceTarget} /></>
      : <GuideTopicsContext.Provider value={guideTopics}>
        <PublicPage catalogPage={catalog} productId={route.startsWith('/products/') ? productRoute?.[1] || route.slice('/products/'.length) : undefined} membershipKind={membershipKind} invalidProductRoute={invalidProductRoute} onPlatformChange={setCatalogPlatform} onProductChange={setCatalogProduct} assistantEnabled={assistantEnabled} referenceRef={setReferenceTarget} />
      </GuideTopicsContext.Provider>}
    {route !== 'guide' && !catalog && <OfficialReference target={referenceTarget} />}
    <AssistantWidget catalogPlatform={route === 'public' ? catalogPlatform : null} starterSubject={route === 'guide' ? guideSubject : catalogProduct} onEnabledChange={setAssistantEnabled} />
  </>;
}
