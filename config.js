/* config.js – nastavení mobilní aplikace Recepty.
 * CLIENT_ID: OAuth Client ID typu „Webová aplikace“ z Google Cloud Console (viz návod NAPOVEDA_Recepty_mobil).
 *            Client ID není tajné (je vidět v každé webové aplikaci s přihlášením Google); tajný klíč se nepoužívá.
 * FOLDER_NAME: název složky na Google Disku, ve které je 07_final a 08_kos (lze změnit v Nastavení aplikace).
 */
window.RECEPTY_CONFIG = {
  CLIENT_ID: "405076598403-nm1u5mibc9eu10rt99dc8gg1oo4peo88.apps.googleusercontent.com",
  FOLDER_NAME: "26_13_Recepty",
  SCOPE: "https://www.googleapis.com/auth/drive",
};
