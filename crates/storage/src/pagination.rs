use crate::domain::{Error, Result};

#[derive(Clone, Copy, Debug)]
pub struct PageRequest<T = i64> {
    pub after: T,
    size: usize,
}

impl<T> PageRequest<T> {
    pub fn new(after: T, size: Option<u32>) -> Result<Self> {
        let size = size.unwrap_or(50);
        if !(1..=50).contains(&size) {
            return Err(Error::invalid("pageSize"));
        }
        Ok(Self {
            after,
            size: size as usize,
        })
    }

    pub fn size(&self) -> usize {
        self.size
    }

    pub fn fetch_limit(&self) -> i64 {
        (self.size + 1) as i64
    }

    pub fn finish<I>(&self, items: &mut Vec<I>, id: impl FnOnce(&I) -> &String) -> Option<String> {
        if items.len() <= self.size {
            return None;
        }
        items.truncate(self.size);
        items.last().map(id).cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_page_size() {
        assert_eq!(PageRequest::new(0, None).unwrap().fetch_limit(), 51);
        for size in [0, 51, u32::MAX] {
            assert!(PageRequest::new(0, Some(size)).is_err());
        }
    }

    #[test]
    fn resumes_after_last_returned_id_only_with_lookahead() {
        let ids = ["9007199254740993", "9007199254740999", "9007199254741001"];
        for size in [1, 2, 3, 50] {
            let mut after = "";
            let mut seen = Vec::new();
            loop {
                let page = PageRequest::new(after, Some(size)).unwrap();
                let mut items: Vec<_> = ids
                    .iter()
                    .copied()
                    .filter(|id| *id > page.after)
                    .take(page.fetch_limit() as usize)
                    .map(String::from)
                    .collect();
                let next = page.finish(&mut items, |id| id);
                seen.extend(items);
                if next.is_none() {
                    break;
                }
                assert_eq!(next.as_ref(), seen.last());
                assert!(seen.len() < ids.len());
                after = seen.last().unwrap();
            }
            assert_eq!(seen, ids);
        }
    }
}
