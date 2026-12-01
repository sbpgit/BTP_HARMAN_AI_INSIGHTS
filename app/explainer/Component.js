/*
 * Launchpad entry (SAP Build Work Zone): the launchpad starts HTML5 apps as SAPUI5 components. This component shows
 * one of the app's pages full-size in a frame, so the pages need no change; each has its own tile:
 *  - index.html: the planner workspaces (tile "IBP Planning Agents", PlanExplainer-display);
 *  - classic.html: the detailed view (tile "IBP Planning Agents – Detailed view", PlanExplainer-detailed, start-up
 *    parameter view=classic). The two pages do not link to each other.
 * Other launchpad start-up parameters (e.g. ?area=OBP7F) are passed on to the page's URL.
 */
sap.ui.define(['sap/ui/core/UIComponent', 'sap/ui/core/HTML'], function (UIComponent, HTML) {
  'use strict';
  var PAGES = { classic: 'classic.html' };
  return UIComponent.extend('ibp.planexplainer.Component', {
    metadata: { manifest: 'json' },
    createContent: function () {
      var params = (this.getComponentData() && this.getComponentData().startupParameters) || {};
      var view = [].concat(params.view || [])[0];
      var url = sap.ui.require.toUrl('ibp/planexplainer/' + (PAGES[view] || 'index.html'));
      var query = Object.keys(params).filter(function (k) { return k !== 'view'; }).map(function (k) {
        return encodeURIComponent(k) + '=' + encodeURIComponent([].concat(params[k])[0]);
      }).join('&');
      var src = url + (query ? '?' + query : '');
      return new HTML({
        // the launchpad's shell bar is 3rem high; the page fills the rest of the window
        content: '<iframe title="IBP Planning Agents" src="' + src.replace(/"/g, '&quot;') + '" ' +
          'style="display:block;width:100%;height:calc(100vh - 3rem);border:0"></iframe>',
        preferDOM: true,
        sanitizeContent: false
      });
    }
  });
});
