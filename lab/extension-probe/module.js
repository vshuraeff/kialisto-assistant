// lab only, not part of the plugin. registers a marked link and a marked component on every extension point
// that plugin.json lists, and shows which restricted apis each place gets. see docs/ui-entry-points.md.
define(['react', 'react-dom/client', '@grafana/data'], (
  React,
  { createRoot },
  { AppPlugin, useRestrictedGrafanaApis }
) => {
  const h = React.createElement;

  function RestrictedApis({ place }) {
    const apis = useRestrictedGrafanaApis();
    // kept to check that the object still works after the component that got it is gone
    if (apis.dashboardMutationAPI) {
      window.probeMutationApi = apis.dashboardMutationAPI;
    }
    return h('span', { 'data-probe-apis': place }, `${place}: restricted apis [${Object.keys(apis).join(', ')}]`);
  }

  class ProbePlugin extends AppPlugin {
    init(meta) {
      for (const { title, description, targets } of meta.extensions.addedLinks) {
        for (const target of targets) {
          this.addLink({
            title,
            description,
            targets: target,
            onClick: (event, { openModal }) =>
              openModal({ title: `Probe link: ${target}`, body: () => h(RestrictedApis, { place: 'modal' }) }),
          });
          this.addComponent({
            title,
            description,
            targets: target,
            component: () =>
              h(
                'div',
                { 'data-probe-component': target, style: { border: '2px dashed magenta', padding: 4 } },
                h(RestrictedApis, { place: target })
              ),
          });
        }
      }

      const host = document.createElement('div');
      host.hidden = true;
      document.body.appendChild(host);
      createRoot(host).render(h(RestrictedApis, { place: 'own root' }));
    }
  }

  return { plugin: new ProbePlugin().setRootPage(() => h(RestrictedApis, { place: 'app page' })) };
});
