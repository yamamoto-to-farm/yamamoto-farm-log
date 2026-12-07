export function renderEditCard({ container }) {
  const title = document.getElementById("page-title");
  if (title) title.textContent = "Cognitoユーザー管理";

  container.insertAdjacentHTML("beforeend", `
    <div class="card">
      <h2>Cognitoユーザー管理</h2>
      <p class="info-line">
        ログイン権限の正本はCognitoのユーザー状態とグループです。
        従業員プロフィールの権限・在籍状態はCognitoから同期されるため、このJSON画面では編集できません。
      </p>
      <a class="primary-btn" href="/admin/access.html">従業員・ログイン管理を開く</a>
    </div>
  `);
}
