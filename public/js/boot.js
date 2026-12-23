// Runs in <head>, before the page is drawn. When a sign-in is saved, the login form stays
// hidden (a small spinner shows instead) until the session is checked, so a refresh doesn't
// flash the login page. admin.js / app.js remove the class once they know the answer.
(function () {
  try {
    var key = /^\/admin/.test(window.location.pathname) ? 'leadpro_admin_token' : 'leadpro_sales_token';
    if (localStorage.getItem(key) || sessionStorage.getItem(key)) {
      document.documentElement.classList.add('auth-pending');
      // Never leave the page blank if something goes wrong while starting up.
      setTimeout(function () { document.documentElement.classList.remove('auth-pending'); }, 15000);
    }
  } catch (e) { /* storage blocked: show the login form as usual */ }
})();
