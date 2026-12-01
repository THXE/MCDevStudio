/* 点击登录弹窗的两个协议链接，验证传给主进程的 URL */
(async () => {
  const agree = document.getElementById('mlAgree');
  const terms = document.getElementById('linkTerms');
  const privacy = document.getElementById('linkPrivacy');

  const before = agree ? agree.checked : null;

  terms?.click();
  privacy?.click();

  // 等 IPC 往返
  await new Promise((r) => setTimeout(r, 400));

  const after = agree ? agree.checked : null;

  return {
    labels: {
      terms: terms ? terms.textContent.trim() : null,
      privacy: privacy ? privacy.textContent.trim() : null
    },
    checkboxUnchanged: before === after
  };
})();
