/** Tailwind build config — replaces the in-page `tailwind.config` used with the Play CDN.
 *  Rebuild after changing classes in any page: npm run build:css */
module.exports = {
  content: ['./*.html', './Blog/**/*.html', './scripts/**/*.js'],
  theme: {
    extend: {
      colors: {
        brand: { dark: '#050511', blue: '#0B0B3B', orange: '#FF8000', slate: '#1e293b', light: '#f8fafc' }
      },
      fontFamily: { display: ['Teko', 'sans-serif'], body: ['Roboto Condensed', 'sans-serif'] }
    }
  }
};
