"use strict";

/* global followingLoadBtn, followingMoreBtn, loadFollowing */

followingLoadBtn.addEventListener("click", () => loadFollowing(true));
followingMoreBtn.addEventListener("click", () => loadFollowing(false));
