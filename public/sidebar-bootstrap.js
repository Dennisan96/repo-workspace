try {
  const collapsed = localStorage.getItem('workspace.sidebarCollapsed.cache') ?? localStorage.getItem('workspace.collapsed')
  document.documentElement.toggleAttribute('data-sidebar-collapsed', collapsed === 'true')
} catch {}
