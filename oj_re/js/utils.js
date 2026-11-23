/**
 * 题型映射（整合 A 套 + B 套）
 */
const typeMap = {
    1: '单项选择题',
    2: '不定项选择题',
    3: '判断题',
    5: '填空题',
    4: '编程题',
    8: '解答题'   // B 套新增
};

const utilsManager = {
    // ==================== 通用工具 ====================
    formatTimestamp: (time) => {
        const date = new Date(time * 1000);
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        const hours = String(date.getHours()).padStart(2, '0');
        const minutes = String(date.getMinutes()).padStart(2, '0');
        return `${year}-${month}-${day} ${hours}:${minutes}`;
    },

    // ==================== 答题卡分组与渲染 ====================
    groupByQuestionType: function(data) {
        const result = {};
        let index = 0;
        $.each(data, function(i, item) {
            const type = item.question_type;
            if (!result[type]) {
                result[type] = {};
            }
            result[type][index] = {
                ...item,
                originalIndex: index
            };
            index++;
        });
        return result;
    },

    processQuestions: function(data) {
        $('.dt_card_list').empty();
        const typeFirstOccurrence = {};
        for (const type in data) {
            if (typeMap[type]) {
                const keys = Object.keys(data[type]).map(Number);
                const minKey = Math.min(...keys);
                typeFirstOccurrence[type] = minKey;
            }
        }
        const sortedTypes = Object.keys(typeFirstOccurrence).sort((a, b) => {
            return typeFirstOccurrence[a] - typeFirstOccurrence[b];
        });
        sortedTypes.forEach(type => {
            const questions = data[type];
            const keys = Object.keys(questions).map(Number).sort((a, b) => a - b);
            const firstIndex = keys[0];
            const lastIndex = keys[keys.length - 1];
            const $card = $(`
                <div class="question_type_item">
                    <p>${typeMap[type]}<span>${firstIndex + 1}-${lastIndex + 1}题</span></p>
                    <ul class="clearfix"></ul>
                </div>
            `);
            const $list = $card.find('ul');
            keys.forEach(key => {
                const qItem = questions[key];
                const qid = qItem.qid;
                const statusClass = (qItem.status === 1 || qItem.status === 2) ? 'answered' : '';
                $list.append(`
                    <li class="question_id ${statusClass}">
                        <a href="javascript:void(0)" onclick="question(${qid})">${key + 1}</a>
                    </li>
                `);
            });
            $('.dt_card_list').append($card);
        });
    },

    // ==================== 单选题（含判断题） ====================
    singleChoiceQuestion: (res) => {
        let cardData = sessionStorageManager.get('card');
        if (!cardData) {
            cardData = card();
            return;
        }
        window.currentQuestionType = res.data.question_type;
        const currentType = res.data.question_type;
        const escapeHtml = (text) => {
            if (!text) return '';
            return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
        };
        const typeQuestions = cardData.filter(item => item.question_type === currentType);
        const answeredCount = typeQuestions.filter(item => item.status === 1 || item.status === 2).length;
        const totalCount = typeQuestions.length;
        $('.answer_title').html(typeMap[currentType] + '（已答' + answeredCount + '/' + totalCount + '）');
        const letter = ['A', 'B', 'C', 'D', 'E', 'F', 'H', 'I', 'J', 'K'];
        const questionNumber = cardData.findIndex(item => item.qid === res.data.id);
        const currentQuestion = cardData.find(item => item.qid === res.data.id);
        const score = currentQuestion?.score || '0.00';
        const currentCardItem = cardData.find(item => item.qid == res.data.id);
        const selectedAnswers = (currentCardItem?.status === 1 || currentCardItem?.status === 2) ? String(currentCardItem.anwer).split(',') : [];
        const answers = res.data.answer.map((item, i) => {
            let content = escapeHtml(item.title);
            content = content
                .replace(/!\[图片\d+\]\((.*?)\)/g, (match, url) => {
                    const safeUrl = escapeHtml(url);
                    return `<img src="${safeUrl}" style="max-width:100%;max-height:303px;height:auto;display:inline-block;vertical-align:middle;margin:0 5px;">`;
                }).replace(/\n/g, '<br>');
            const isChecked = selectedAnswers && selectedAnswers == item.id ? 'checked' : '';
            return `<div class="answer_item">
                <input type="radio" class="answer" id="answer${i}" name="answer" value="${item.id}" ${isChecked}>
                 <label for="answer${i}">${letter[i]}： </label>
                <p>${content}</p>
            </div>`;
        }).join('');
        const html = `<div class="question">
        <h3 class="sc_id">第${questionNumber + 1}题：${score}分</h3>
            ${res.data.describe}
            <div class="answer_choice">${answers}</div>
        </div>`;
        $('#id').val(res.data.id);
        $('.answer_main_keguan').show().find('.question_keguan').html(html);
        $('.answer_main_zhuguan').hide().find('.sc_question').html('');
        document.querySelectorAll('.answer_main_keguan').forEach(el => {
            el.innerHTML = el.innerHTML.replace(/&nbsp;/g, ' ');
        });

        const currentIndex = cardData.findIndex(item => item.qid == res.data.id);
        const isLast = (currentIndex === cardData.length - 1);
        $('.ansub2').toggle(isLast);
    },

    // ==================== 多选题 ====================
    multipleChoiceQuestions: (res) => {
        let cardData = sessionStorageManager.get('card');
        if (!cardData) {
            cardData = card();
            return;
        }
        window.currentQuestionType = res.data.question_type;
        const currentType = res.data.question_type;
        const escapeHtml = (text) => {
            if (!text) return '';
            return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
        };
        const typeQuestions = cardData.filter(item => item.question_type === currentType);
        const answeredCount = typeQuestions.filter(item => item.status === 1 || item.status === 2).length;
        const totalCount = typeQuestions.length;
        $('.answer_title').html(typeMap[currentType] + '（已答' + answeredCount + '/' + totalCount + '）');
        const letter = ['A', 'B', 'C', 'D', 'E', 'F', 'H', 'I', 'J', 'K'];
        const currentCardItem = cardData.find(item => item.qid == res.data.id);
        const selectedAnswers = currentCardItem?.status === 1 || currentCardItem?.status === 2 ? String(currentCardItem.anwer).split(',') : [];
        const answers = res.data.answer.map((item, i) => {
            let content = escapeHtml(item.title);
            content = content
                .replace(/!\[图片\d+\]\((.*?)\)/g, (match, url) => {
                    const safeUrl = escapeHtml(url);
                    return `<img src="${safeUrl}" style="max-width:100%;max-height:303px;height:auto;display:inline-block;vertical-align:middle;margin:0 5px;">`;
                }).replace(/\n/g, '<br>');
            const isChecked = selectedAnswers.includes(String(item.id)) ? 'checked' : '';
            return `<div class="answer_item">
            <input type="checkbox" class="answer" id="answer${i}" name="answer" value="${item.id}" ${isChecked}>
             <label for="answer${i}">${letter[i]}： </label>
            <p>${content}</p>
        </div>`;
        }).join('');
        const questionNumber = cardData.findIndex(item => item.qid === res.data.id);
        const currentQuestion = cardData.find(item => item.qid === res.data.id);
        const score = currentQuestion?.score || '0.00';
        const html = `<div class="question">
        <h3 class="sc_id">第${questionNumber + 1}题：${score}分</h3>
        ${res.data.describe}
        <div class="answer_choice">${answers}</div>
    </div>`;
        $('#id').val(res.data.id);
        $('.answer_main_keguan').show().find('.question_keguan').html(html);
        $('.answer_main_zhuguan').hide().find('.sc_question').html('');
        document.querySelectorAll('.answer_main_keguan').forEach(el => {
            el.innerHTML = el.innerHTML.replace(/&nbsp;/g, ' ');
        });

        const currentIndex = cardData.findIndex(item => item.qid == res.data.id);
        const isLast = (currentIndex === cardData.length - 1);
        $('.ansub2').toggle(isLast);
    },

    // ==================== 填空题 ====================
    blanksChoiceQuestion: (res) => {
        let cardData = sessionStorageManager.get('card');
        if (!cardData) {
            cardData = card();
            return;
        }
        window.currentQuestionType = res.data.question_type;
        const currentType = res.data.question_type;
        const typeQuestions = cardData.filter(item => item.question_type === currentType);
        const answeredCount = typeQuestions.filter(item => item.status === 1 || item.status === 2).length;
        const totalCount = typeQuestions.length;
        $('.answer_title').html(typeMap[currentType] + '（已答' + answeredCount + '/' + totalCount + '）');
        const questionNumber = cardData.findIndex(item => item.qid === res.data.id);
        const currentQuestion = cardData.find(item => item.qid === res.data.id);
        const score = currentQuestion?.score || '0.00';
        const currentCardItem = cardData.find(item => item.qid == res.data.id);
        const selectedAnswers = (currentCardItem?.status === 1 || currentCardItem?.status === 2) ? String(currentCardItem.anwer).split('~') : [];
        const answers = res.data.blanks.map((item, i) => {
            const user_answer = selectedAnswers[i] ? selectedAnswers[i] : '';
            return `<div class="fill_item">
                <label for="answer${i}">${i + 1}：</label>
                <input type="text" class="fill" id="answer${i}" value="${user_answer}" name="answer" placeholder="请填写对应空的答案" autocomplete="off">
            </div>`;
        }).join('');
        const html = `<div class="question">
        <h3 class="sc_id">第${questionNumber + 1}题：${score}分</h3>
            ${res.data.describe}
            <div class="fill_blanks">${answers}</div>
        </div>`;
        $('#id').val(res.data.id);
        $('.answer_main_keguan').show().find('.question_keguan').html(html);
        $('.answer_main_zhuguan').hide().find('.sc_question').html('');
        document.querySelectorAll('.answer_main_keguan').forEach(el => {
            el.innerHTML = el.innerHTML.replace(/&nbsp;/g, ' ');
        });

        const currentIndex = cardData.findIndex(item => item.qid == res.data.id);
        const isLast = (currentIndex === cardData.length - 1);
        $('.ansub2').toggle(isLast);
    },

    programmingQuestions: (res) => {
        let cardData = sessionStorageManager.get('card');
        if (!cardData) {
            cardData = card();
            if (!cardData) return;
        }

        window.currentQuestionType = res.data.question_type;
        const currentType = res.data.question_type;

        // ---- 题型统计 ----
        const typeQuestion = cardData.filter(item => item.question_type === currentType);
        const answeredCount = typeQuestion.filter(item => item.status === 1 || item.status === 2).length;
        const totalCount = typeQuestion.length;
        $('.answer_title').html(`${typeMap[currentType]}`);

        // ---- 当前题目信息 ----
        const questionNumber = cardData.findIndex(item => item.qid === res.data.id);
        const currentQuestion = cardData.find(item => item.qid === res.data.id);
        const currentIndex = cardData.findIndex(item => item.qid === res.data.id);
        const isLastQuestion = currentIndex === cardData.length - 1;
        if (isLastQuestion) {
            $('#next_qid').hide();
        } else {
            $('#next_qid').show();
        }
        const score = currentQuestion ? currentQuestion.score : '0.00';

        // ---- 语言映射 ----
        const languageMap = {"1": 'c', "2": 'cpp', "3": 'java', "4": 'python'};
        const langMap = {'c':'C语言', 'cpp':'C++', 'java':'Java', 'python':'Python'};

        // ===== 新增：语言动态控制 =====
        const supportedLanguages = window.examLanguage || [];  // 从 paper() 中解析的数组
        // 控制 select 选项可用性
        $('#codeSelection option').each(function(){
            const val = $(this).val();
            if (supportedLanguages.indexOf(val) === -1){
                $(this).prop('disabled', true).css('color', '#ccc');
            }else{
                $(this).prop('disabled', false).css('color', '');
            }
        });
        // 默认选中：优先使用题目已保存的语言，否则选第一个支持的语言
        let defaultLang = supportedLanguages[0] || 'c';
        if (currentQuestion && currentQuestion.language_type) {
            const savedLang = languageMap[currentQuestion.language_type];
            if (supportedLanguages.indexOf(savedLang) !== -1) {
                defaultLang = savedLang;
            }
        }
        $('#codeSelection').val(defaultLang);


        // ===== 原有：渲染题目内容 =====
        // （以下为原 formatting 逻辑，不变）
        const formatText = (text) => {
            if (!text) return '';
            const escaped = text
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#039;');
            return escaped.replace(/\n/g, '<br>');
        };
        // 时间限制格式化：毫秒 → 友好展示
        const formatTimeLimit = (ms) => {
            const n = Number(ms);
            if (!n || isNaN(n) || n <= 0) return '不限';
            if (n >= 1000) {
                const s = n / 1000;
                const sText = Number.isInteger(s) ? s : s.toFixed(2).replace(/\.?0+$/, '');
                return `${n} 毫秒（即 ${sText} 秒）`;
            }
            return `${n} 毫秒`;
        };

// 内存限制格式化
        const formatMemoryLimit = (mb) => {
            const n = Number(mb);
            if (!n || isNaN(n) || n <= 0) return '不限';
            return `${n} MB`;
        };
        const escapeHtml = (text) => {
            if (!text) return '';
            return text
                .replace(/&/g, "&amp;")
                .replace(/</g, "&lt;")
                .replace(/>/g, "&gt;")
                .replace(/"/g, "&quot;")
                .replace(/'/g, "&#039;");
        };

        let input_format = formatText(res.data.programming.input_format);
        input_format = input_format.replace(/!\[图片\d+\]\((.*?)\)/g, (match, url) => {
            const safeUrl = escapeHtml(url);
            return `<img src="${safeUrl}" style="max-width:100%;max-height:303px;height:auto;display:inline-block;vertical-align:middle;margin:0 5px;">`;
        }).replace(/\n/g, '<br>');
        let output_format = formatText(res.data.programming.output_format);
        output_format = output_format.replace(/!\[图片\d+\]\((.*?)\)/g, (match, url) => {
            const safeUrl = escapeHtml(url);
            return `<img src="${safeUrl}" style="max-width:100%;max-height:303px;height:auto;display:inline-block;vertical-align:middle;margin:0 5px;">`;
        }).replace(/\n/g, '<br>');
        let sample_1 = formatText(res.data.programming.sample_1);
        sample_1 = sample_1.replace(/!\[图片\d+\]\((.*?)\)/g, (match, url) => {
            const safeUrl = escapeHtml(url);
            return `<img src="${safeUrl}" style="max-width:100%;max-height:303px;height:auto;display:inline-block;vertical-align:middle;margin:0 5px;">`;
        }).replace(/\n/g, '<br>');
        let sample_2 = formatText(res.data.programming.sample_2);
        sample_2 = sample_2.replace(/!\[图片\d+\]\((.*?)\)/g, (match, url) => {
            const safeUrl = escapeHtml(url);
            return `<img src="${safeUrl}" style="max-width:100%;max-height:303px;height:auto;display:inline-block;vertical-align:middle;margin:0 5px;">`;
        }).replace(/\n/g, '<br>');
        let prompt = formatText(res.data.programming.prompt);
        prompt = prompt.replace(/!\[图片\d+\]\((.*?)\)/g, (match, url) => {
            const safeUrl = escapeHtml(url);
            return `<img src="${safeUrl}" style="max-width:100%;max-height:303px;height:auto;display:inline-block;vertical-align:middle;margin:0 5px;">`;
        }).replace(/\n/g, '<br>');

        let html = `
        <h3 class="sc_id">第${questionNumber + 1}题：${score}分</h3>
        <p class="question_small_title">题目描述</p>
        ${res.data.describe}
       <p class="question_small_title">运行限制</p>
        <div class="question_require">
            <p>系统将使用多组测试数据（测试点）对程序进行自动评测，而非仅评测题目给出的输入输出样例。</p>
            <p>每个测试点均独立计时、独立计量内存，须同时满足以下限制：</p>
            <p>· 时间限制：每个测试点不超过 ${formatTimeLimit(res.data.programming.single_time)}</p>
            <p>· 内存限制：每个测试点不超过 ${formatMemoryLimit(res.data.programming.single_memory)}</p>
            <p style="margin-top:6px;">任一测试点超出时间或内存限制，该测试点即判定为不通过，不予计分。请合理设计算法，注意程序的时间效率与空间效率。</p>
        </div>
        <p class="question_small_title">输入格式</p>
        <div class="question1">${input_format}</div>
        <p class="question_small_title">输出格式</p>
        <div class="question1">${output_format}</div>
        <p class="question_small_title">输入输出样例1：<span>输入输出样例仅供调试，评测所用测试数据不包含上述样例</span></p>
        <div class="sc_demo">${sample_1}</div>
        <p class="question_small_title">输入输出样例2：<span>输入输出样例仅供调试，评测所用测试数据不包含上述样例</span></p>
        <div class="sc_demo">${sample_2}</div>
    `;
        if (res.data.programming.prompt) {
            html += `
            <p class="question_small_title">提示信息：<span>一定要仔细查看提示信息</span></p>
            <div class="sc_demo">${prompt}</div>
        `;
        }

        // ===== 渲染到页面 =====
        $('#id').val(res.data.id);
        $('.answer_main_zhuguan').show().find('.sc_question').html(html);
        $('.answer_main_keguan').hide().find('.question_keguan').html('');
        // 初始化编辑器（代码编辑框）
        programmingInit({
            id: currentQuestion ? currentQuestion.id : ' ',
            code: currentQuestion ? currentQuestion.anwer : ' ',
            language: defaultLang   // 传入默认语言
        });

        // 控制交卷按钮显示（最后一题才显示）
        const lastIndex = cardData.length - 1;
        const isLast = (currentIndex === lastIndex);
        $('.ansub2').toggle(isLast);
    },

    // ==================== 解答题（图片上传，B 套完整逻辑） ====================
    imageUploadQuestion: (res) => {
        let cardData = sessionStorageManager.get('card');
        if (!cardData) {
            cardData = card();
            if (!cardData) return;
        }
        window.currentQuestionType = 8;
        const currentType = 8;

        const typeQuestions = cardData.filter(item => item.question_type === currentType);
        const answeredCount = typeQuestions.filter(item => item.status === 1 || item.status === 2).length;
        const totalCount = typeQuestions.length;
        $('.answer_title').html(`${typeMap[currentType]}（已答${answeredCount}/${totalCount}）`);

        const questionNumber = cardData.findIndex(item => item.qid === res.data.id);
        const currentQuestion = cardData.find(item => item.qid === res.data.id);
        const score = currentQuestion?.score || '0.00';

        const savedImageUrl = (currentQuestion?.status === 1 || currentQuestion?.status === 2) ? (currentQuestion.anwer || '') : '';

        const uniqueId = `image_upload_${res.data.id}`;

        let html = `
    <div class="question" id="${uniqueId}">
        <h3 class="sc_id">第${questionNumber + 1}题：${score}分</h3>
        <div class="question-describe">${res.data.describe}</div>
        <div class="image-upload-crmeb" style="margin: 20px 0; text-align: center;">
            <div class="crmeb-upload-card" style="
                width: 120px;
                height: 120px;
                margin: 0 auto;
                border: 1px solid #e4e7ed;
                border-radius: 6px;
                background-color: #fafafa;
                display: flex;
                flex-direction: column;
                justify-content: center;
                align-items: center;
                cursor: pointer;
                transition: all 0.3s;
                position: relative;
                overflow: hidden;
            ">
                <div class="upload-add" style="text-align: center;">
                    <i class="layui-icon layui-icon-add-1" style="font-size: 32px; color: #8c939d;"></i>
                    <p style="margin-top: 4px; font-size: 12px; color: black;">点击上传答案</p>
                </div>
                <img class="preview-img" style="display: none; width: 100%; height: 100%; object-fit: contain;" alt="预览图">
                <div class="remove-img" style="
                    position: absolute;
                    top: 4px;
                    right: 4px;
                    background: rgba(0,0,0,0.6);
                    border-radius: 50%;
                    width: 20px;
                    height: 20px;
                    text-align: center;
                    line-height: 18px;
                    color: #fff;
                    font-size: 16px;
                    cursor: pointer;
                    display: none;
                    z-index: 2;
                ">×</div>
            </div>
            <div class="upload-tip" style="margin-top: 8px; font-size: 12px; color: red; text-align: center;">
                <div>支持jpg、png、gif，不超过10MB</div>
                <div style="margin-top: 4px;">如遇网络卡顿无法上传答案，请在考试时间内将答案提交备用邮箱：3008037165@qq.com（备注：姓名+学校）</div>
            </div>
            <input type="file" id="fileInput_${res.data.id}" accept="image/jpeg,image/jpg,image/png,image/gif" style="display:none;">
            <input type="hidden" id="answerImage_${res.data.id}" value="${savedImageUrl}">
        </div>
    </div>
    `;

        $('#id').val(res.data.id);
        $('.answer_main_keguan').show().find('.question_keguan').html(html);
        $('.answer_main_zhuguan').hide();

        const $container = $(`#${uniqueId}`);
        const $uploadCard = $container.find('.crmeb-upload-card');
        const $fileInput = $(`#fileInput_${res.data.id}`);
        const $hiddenInput = $(`#answerImage_${res.data.id}`);
        const $uploadAddDiv = $container.find('.upload-add');
        const $previewImg = $container.find('.preview-img');
        const $removeBtn = $container.find('.remove-img');

        if (savedImageUrl && savedImageUrl !== '') {
            $uploadAddDiv.hide();
            $previewImg.attr('src', savedImageUrl).show();
            $removeBtn.show();
            $uploadCard.css('border-color', '#409eff');
        }

        $removeBtn.on('click', function(e) {
            e.stopPropagation();
            $uploadAddDiv.show();
            $previewImg.hide().attr('src', '');
            $removeBtn.hide();
            $hiddenInput.val('');
            $uploadCard.css('border-color', '#e4e7ed');
            $fileInput.val('');
        });

        const handleFileSelect = () => {
            $fileInput.click();
        };

        const handleFileSelectWithFullscreen = () => {
            const wasFullscreen = !!(document.fullscreenElement || document.webkitFullscreenElement);
            if (wasFullscreen && typeof FullscreenManager !== 'undefined' && FullscreenManager.exitFullscreen) {
                FullscreenManager.exitFullscreen();
            } else if (wasFullscreen) {
                document.exitFullscreen?.();
            }
            setTimeout(() => {
                handleFileSelect();
                const onFocus = () => {
                    if (wasFullscreen && FullscreenManager && FullscreenManager.requestFullscreen) {
                        FullscreenManager.requestFullscreen();
                    } else if (wasFullscreen) {
                        document.documentElement.requestFullscreen?.();
                    }
                    window.removeEventListener('focus', onFocus);
                };
                window.addEventListener('focus', onFocus, { once: true });
                setTimeout(() => {
                    if (wasFullscreen && !(document.fullscreenElement || document.webkitFullscreenElement)) {
                        FullscreenManager?.requestFullscreen?.() || document.documentElement.requestFullscreen?.();
                    }
                    window.removeEventListener('focus', onFocus);
                }, 3000);
            }, 50);
        };

        $uploadCard.off('click').on('click', handleFileSelectWithFullscreen);

        $fileInput.off('change').on('change', function(e) {
            const file = e.target.files[0];
            if (!file) return;

            const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif'];
            if (!allowedTypes.includes(file.type)) {
                layer.msg('只支持 jpg、png、gif 格式图片', { icon: 5 });
                return;
            }
            if (file.size > 10 * 1024 * 1024) {
                layer.msg('图片大小不能超过10MB', { icon: 5 });
                return;
            }

            const localUrl = URL.createObjectURL(file);
            $uploadAddDiv.hide();
            $previewImg.attr('src', localUrl).show();
            $removeBtn.show();
            $uploadCard.css('border-color', '#409eff');

            const formData = new FormData();
            formData.append('file', file);
            formData.append('qid', res.data.id);
            const uploadTip = layer.load(1, { shade: 0.3 });
            $.ajax({
                url: '/index/File/uploadFile',
                type: 'POST',
                data: formData,
                processData: false,
                contentType: false,
                dataType: 'json',
                success: function(resp) {
                    layer.close(uploadTip);
                    if (resp.code === 200 && resp.url) {
                        $hiddenInput.val(resp.url);
                        $previewImg.attr('src', resp.url);
                        URL.revokeObjectURL(localUrl);
                        layer.msg('上传成功', { icon: 6, time: 1500 });
                    } else {
                        layer.msg(resp.msg || '图片上传失败', { icon: 5 });
                        $uploadAddDiv.show();
                        $previewImg.hide().attr('src', '');
                        $removeBtn.hide();
                        $uploadCard.css('border-color', '#e4e7ed');
                    }
                },
                error: function() {
                    layer.close(uploadTip);
                    layer.msg('网络错误，上传失败', { icon: 5 });
                    $uploadAddDiv.show();
                    $previewImg.hide().attr('src', '');
                    $removeBtn.hide();
                    $uploadCard.css('border-color', '#e4e7ed');
                }
            });
            $fileInput.val('');
        });

        $previewImg.on('click', function(e) {
            e.stopPropagation();
            const imgUrl = $(this).attr('src');
            if (imgUrl) {
                layer.photos({
                    photos: {
                        "title": "图片预览",
                        "data": [{ "src": imgUrl, "alt": "答题图片" }]
                    },
                    anim: 5,
                    closeBtn: 1
                });
            }
        });
    }
};