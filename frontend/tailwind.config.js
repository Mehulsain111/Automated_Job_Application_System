/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ["./app/**/*.{js,jsx}", "./components/**/*.{js,jsx}"],
  theme: {
    extend: {
      boxShadow: {
        soft: "0 25px 80px -30px rgba(15, 23, 42, 0.9)",
      },
    },
  },
  plugins: [],
};
